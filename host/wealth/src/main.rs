//! DeckPad's wealth worker: prices stash tabs with Exilence CE's own code. Nothing of Exilence is
//! changed or ported: `ninja` fetches poe.ninja's price tables, `domain` matches items to them
//! (`PriceTable::price_tabs`), exactly as Exilence CE's snapshots do.
//!
//! One JSON request per line on stdin, one JSON answer per line on stdout:
//!   {"cmd":"price","league":"…","tabs":[{"id":"…","items":[GGG items]}],"options":{…}}
//!     → {"total","divine","prices","tabs":[{"id","value","rows":[{"name","stack","unit","total",…}]}]}
//!   {"cmd":"leagues"} → {"leagues":["…"]}
//! A failure answers {"error":"…"}.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use domain::ggg::Item;
use domain::item_definition::ItemDefinition;
use domain::pricing::{PriceEntry, PriceTable, PricingOptions, TabId, TabItems, currency_rate};
use ninja::{Ninja, Overviews};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// How long a league's price table is used before asking poe.ninja again (conditionally).
const PRICES_FOR: Duration = Duration::from_secs(10 * 60);

#[derive(Deserialize)]
struct Tab {
    id: String,
    #[serde(default)]
    items: Vec<Item>,
    /// A map stash's sub-tabs as its one read lists them: how many maps of each tier (or unique map).
    #[serde(default)]
    maps: Vec<MapCount>,
}

#[derive(Deserialize)]
struct MapCount {
    /// "tier16", "unique"…
    section: String,
    /// "Map (Tier 16)", or the unique map's name.
    name: String,
    count: u32,
}

/// A map stash section's price per map: a unique map's own price; for a tier, the median of poe.ninja's
/// prices for that tier's (non-blighted) maps, which is what a map of the tier typically sells for.
fn map_price<'a>(entries: &'a [PriceEntry], m: &MapCount) -> Option<(f64, Option<&'a PriceEntry>)> {
    if let Some(tier) = m.section.strip_prefix("tier").and_then(|t| t.parse::<u32>().ok()) {
        let mut prices: Vec<f64> = entries
            .iter()
            .filter(|e| e.key.tier == Some(tier) && e.key.frame_type != Some(3))
            .filter(|e| e.details_page.as_deref().is_some_and(|p| p.starts_with("map")))
            .map(|e| e.calculated)
            .filter(|p| *p > 0.0)
            .collect();
        if prices.is_empty() {
            return None;
        }
        prices.sort_by(|a, b| a.total_cmp(b));
        return Some((prices[prices.len() / 2], None));
    }
    entries
        .iter()
        .filter(|e| e.key.name == m.name && e.calculated > 0.0)
        .min_by(|a, b| a.calculated.total_cmp(&b.calculated))
        .map(|e| (e.calculated, Some(e)))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Options {
    low_confidence_pricing: bool,
    price_threshold: f64,
    total_price_threshold: f64,
    exempt_lifeforce_and_markers: bool,
}

#[derive(Deserialize)]
struct Request {
    cmd: String,
    #[serde(default)]
    league: String,
    #[serde(default)]
    tabs: Vec<Tab>,
    #[serde(default)]
    options: Options,
}

struct Prices {
    entries: Vec<PriceEntry>,
    overviews: Overviews,
    at: Instant,
}

struct Worker {
    ninja: Ninja,
    leagues: HashMap<String, Prices>,
}

impl Worker {
    async fn prices(&mut self, league: &str) -> Result<&[PriceEntry], String> {
        let stale = self.leagues.get(league).is_none_or(|p| p.at.elapsed() > PRICES_FOR);
        if stale {
            let mut overviews = self.leagues.remove(league).map(|p| p.overviews).unwrap_or_default();
            match self.ninja.price_table(league, &mut overviews).await {
                Ok(entries) => {
                    self.leagues.insert(league.to_owned(), Prices { entries, overviews, at: Instant::now() });
                }
                Err(e) => {
                    eprintln!("poe.ninja {league}: {e}");
                    return Err(e.to_string());
                }
            }
        }
        Ok(&self.leagues[league].entries)
    }

    async fn handle(&mut self, req: Request) -> Result<Value, String> {
        match req.cmd.as_str() {
            "leagues" => Ok(json!({ "leagues": self.ninja.price_leagues().await.map_err(|e| e.to_string())? })),
            "price" => {
                let options = PricingOptions {
                    low_confidence_pricing: req.options.low_confidence_pricing,
                    price_threshold: req.options.price_threshold,
                    total_price_threshold: req.options.total_price_threshold,
                    exempt_lifeforce_and_markers: req.options.exempt_lifeforce_and_markers,
                };
                let entries = self.prices(&req.league).await?;
                let items: Vec<TabItems> = req
                    .tabs
                    .iter()
                    .map(|t| TabItems { id: TabId::Stash(t.id.clone()), items: t.items.iter().collect() })
                    .collect();
                let table = PriceTable::new(entries, &options, &[]);
                let priced = table.price_tabs(&items);
                let mut total = priced.total_value();
                let tabs: Vec<Value> = priced
                    .tabs
                    .iter()
                    .zip(&req.tabs)
                    .map(|(t, asked)| {
                        let id = match &t.id {
                            TabId::Stash(id) => id.clone(),
                            TabId::Character => "character".into(),
                        };
                        let rows: Vec<Value> = t
                            .rows
                            .iter()
                            .map(|r| {
                                let d = &priced.definitions[r.definition];
                                row(&d.definition, d.price, r.stack_size, r.total, table.matching_price(&d.definition))
                            })
                            .collect();
                        let mut rows = rows;
                        let mut value = t.value;
                        for m in &asked.maps {
                            if let Some((unit, entry)) = map_price(entries, m) {
                                let sum = unit * f64::from(m.count);
                                value += sum;
                                total += sum;
                                rows.push(json!({
                                    "name": m.name, "typeLine": m.name, "icon": entry.map(|e| e.key.icon.clone()).unwrap_or_default(),
                                    "frameType": if m.section == "unique" { 3 } else { 0 }, "tier": m.section.strip_prefix("tier").and_then(|t| t.parse::<u32>().ok()).unwrap_or(0),
                                    "links": 0, "level": 0, "quality": 0, "corrupted": false, "variant": "",
                                    "stack": m.count, "unit": unit, "total": sum, "trend": entry.and_then(|e| e.sparkline.as_ref()).map(|s| s.total_change),
                                    "listings": entry.map(|e| e.count), "category": if m.section == "unique" { "unique-maps" } else { "maps" }, "estimate": entry.is_none(),
                                }));
                            }
                        }
                        json!({ "id": id, "value": value, "rows": rows })
                    })
                    .collect();
                Ok(json!({
                    "total": total,
                    "divine": currency_rate(entries, &[], "Divine Orb"),
                    "prices": entries.len(),
                    "tabs": tabs,
                }))
            }
            other => Err(format!("unknown command {other}")),
        }
    }
}

fn row(d: &ItemDefinition, unit: f64, stack: u32, total: f64, entry: Option<&PriceEntry>) -> Value {
    json!({
        "name": d.name, "typeLine": d.type_line, "icon": d.icon, "frameType": d.frame_type,
        "tier": d.tier, "links": d.links, "level": d.level, "quality": d.quality, "corrupted": d.corrupted,
        "variant": d.variant, "stack": stack, "unit": unit, "total": total,
        "trend": entry.and_then(|e| e.sparkline.as_ref()).map(|s| s.total_change),
        "listings": entry.map(|e| e.count),
        // poe.ninja's category, the first part of the entry's page ("divination-cards/…"): the breakdown's groups.
        "category": entry.and_then(|e| e.details_page.as_deref()).and_then(|p| p.split('/').next()),
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let agent = format!("DeckPad/{} (stash tracker; Exilence CE pricing)", env!("CARGO_PKG_VERSION"));
    // poe.ninja through the hub's cache when the hub says where (DECKPAD_NINJA_URL), else poe.ninja itself.
    let base = std::env::var("DECKPAD_NINJA_URL").unwrap_or_else(|_| ninja::API_URL.to_owned());
    let ninja = match Ninja::new(&base, agent) {
        Ok(n) => n,
        Err(e) => {
            eprintln!("no HTTP client: {e}");
            std::process::exit(1);
        }
    };
    let mut worker = Worker { ninja, leagues: HashMap::new() };
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    println!("{}", json!({ "ready": true }));
    while let Ok(Some(line)) = lines.next_line().await {
        let answer = match serde_json::from_str::<Request>(&line) {
            Ok(req) => worker.handle(req).await.unwrap_or_else(|e| json!({ "error": e })),
            Err(e) => json!({ "error": format!("bad request: {e}") }),
        };
        let mut text = answer.to_string();
        text.push('\n');
        if out.write_all(text.as_bytes()).await.is_err() || out.flush().await.is_err() {
            break;
        }
    }
}
