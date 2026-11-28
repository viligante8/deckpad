-- Path of Building, headless, as a worker for deckhost.
--
-- Run with LuaJIT from PoB's src folder:  luajit /path/to/worker.lua
-- It loads PoB the way its own HeadlessWrapper.lua does, fills in what a headless PoB lacks
-- (lua-utf8, Inflate/Deflate, downloads, time, a user folder), then answers requests:
-- one JSON object per line on stdin, one reply per line on stdout, prefixed with \30 (record
-- separator) so PoB's own console output on stdout can't be mistaken for a reply.
--
-- Everything that matters is PoB's own code: its character import, its build-site links, its
-- calculations, its sidebar (statBox) and its item tooltips, comparisons included.

local REPLY = "\30"

-- An error for the person (no stack trace in the hub's log).
local function fail(msg) error({ user = tostring(msg) }, 0) end
local ffi = require("ffi")

package.path = "../runtime/lua/?.lua;../runtime/lua/?/init.lua;" .. package.path
local json = require("dkjson")

-- ---- lua-utf8 (a C module PoB ships as a DLL) ------------------------------------------------
-- PoB uses it to edit text fields and to put thousands separators into numbers. Byte functions
-- do for both, except reverse, which must keep multi-byte characters whole.
package.preload["lua-utf8"] = function()
	local u = setmetatable({}, { __index = string })
	function u.reverse(s)
		local chars = {}
		for ch in s:gmatch("[%z\1-\127\194-\244][\128-\191]*") do table.insert(chars, 1, ch) end
		return table.concat(chars)
	end
	function u.next(s, i, step)
		step = step or 1
		i = (i or 0) + step
		while i >= 1 and i <= #s and s:byte(i) >= 128 and s:byte(i) < 192 do i = i + step end
		if i < 1 or i > #s then return nil end
		return i
	end
	return u
end

-- ---- zlib, for build codes (SimpleGraphic provides these in the real app) ------------------------
ffi.cdef [[
	unsigned long compressBound(unsigned long sourceLen);
	int compress2(uint8_t *dest, unsigned long *destLen, const uint8_t *source, unsigned long sourceLen, int level);
	typedef struct z_stream_s {
		const uint8_t *next_in; unsigned avail_in; unsigned long total_in;
		uint8_t *next_out; unsigned avail_out; unsigned long total_out;
		const char *msg; void *state; void *zalloc; void *zfree; void *opaque;
		int data_type; unsigned long adler; unsigned long reserved;
	} z_stream;
	int inflateInit2_(z_stream *strm, int windowBits, const char *version, int stream_size);
	int inflate(z_stream *strm, int flush);
	int inflateEnd(z_stream *strm);
	const char *zlibVersion(void);
	struct timeval { long tv_sec; int tv_usec; };
	int gettimeofday(struct timeval *tv, void *tz);
]]
local zlib = ffi.load(ffi.os == "Windows" and "zlib1" or "z")

local function inflate(data)
	local strm = ffi.new("z_stream")
	if zlib.inflateInit2_(strm, 15 + 32, zlib.zlibVersion(), ffi.sizeof(strm)) ~= 0 then return nil, "inflateInit failed" end
	local input = ffi.new("uint8_t[?]", #data)
	ffi.copy(input, data, #data)
	strm.next_in, strm.avail_in = input, #data
	local chunk, out = 262144, {}
	local buf = ffi.new("uint8_t[?]", chunk)
	local ret
	repeat
		strm.next_out, strm.avail_out = buf, chunk
		ret = zlib.inflate(strm, 0)
		if ret ~= 0 and ret ~= 1 then zlib.inflateEnd(strm); return nil, "inflate error " .. ret end
		out[#out + 1] = ffi.string(buf, chunk - strm.avail_out)
	until ret == 1 or (strm.avail_in == 0 and strm.avail_out ~= 0)
	zlib.inflateEnd(strm)
	return table.concat(out)
end

local function deflate(data)
	local size = ffi.new("unsigned long[1]", zlib.compressBound(#data))
	local out = ffi.new("uint8_t[?]", size[0])
	if zlib.compress2(out, size, data, #data, 9) ~= 0 then return nil, "compress failed" end
	return ffi.string(out, size[0])
end

local function now()
	local tv = ffi.new("struct timeval")
	ffi.C.gettimeofday(tv, nil)
	return tonumber(tv.tv_sec) * 1000 + math.floor(tv.tv_usec / 1000)
end
local started = now()

-- ---- PoB, as HeadlessWrapper.lua starts it ---------------------------------------------------------
dofile("_SimpleGraphic.def.lua")

function GetVirtualScreenSize() return 1920, 1080 end
function GetTime() return now() - started end
function Inflate(data) return inflate(data) end
function Deflate(data) return deflate(data) end
local userPath = os.getenv("DECKPAD_POB_USER") or os.tmpname():gsub("[^/]+$", "")
function GetUserPath() return userPath end
-- The real app opens links in a browser; the Deck opens them itself, so there's nothing to do.
function OpenURL() end

__callbackTable__ = {}
function runCallback(name, ...)
	if __callbackTable__[name] then
		return __callbackTable__[name](...)
	elseif __mainObject__ and __mainObject__[name] then
		return __mainObject__[name](__mainObject__, ...)
	end
end

local l_require = require
function require(name)
	if name == "lcurl.safe" then return end -- downloads go through launch:DownloadPage below
	return l_require(name)
end

-- PoB prints its console to stdout; keep it, but never on a line that starts with REPLY.
local out = io.stdout
out:setvbuf("line")

dofile("Launch.lua")
__mainObject__.continuousIntegrationMode = os.getenv("CI")

-- ---- downloads ---------------------------------------------------------------------------------
-- PoB fetches with lcurl in a sub-script; here curl does it, synchronously, for the hosts PoB's
-- imports use (the character API and the build sites in Modules/BuildSiteTools.lua).
local ALLOWED = { "pathofexile.com", "pobb.in", "maxroll.gg", "pob.codes", "poe.ninja", "pastebin.com",
	"pastebinp.com", "rentry.co", "poedb.tw" }

local function allowed(url)
	local host = url:match("^https?://([^/:?#]+)")
	if not host then return false end
	host = host:lower()
	for _, h in ipairs(ALLOWED) do
		if host == h or host:sub(-(#h + 1)) == "." .. h then return true end
	end
	return false
end

local function shellQuote(s) return "'" .. tostring(s):gsub("'", "'\\''") .. "'" end

-- Path of Exile's own site goes through deckhost's gate (poegate.go), which paces every request to it
-- by GGG's limits and refuses during a lockout; without the gate, nothing goes there at all.
local GATE = os.getenv("DECKPAD_POE_GATE")
local background = false -- the request being answered is a refresh nobody tapped for (req.background)
local function isPoE(url)
	local host = (url:match("^https?://([^/:?#]+)") or ""):lower()
	return host == "pathofexile.com" or host:sub(-#".pathofexile.com") == ".pathofexile.com"
end
local function urlEncode(s) return (s:gsub("[^%w%-_%.~]", function(c) return string.format("%%%02X", c:byte()) end)) end

local function download(url, params)
	params = params or {}
	if not allowed(url) then return nil, "host not allowed: " .. url end
	if isPoE(url) then
		if not GATE or GATE == "" then return nil, "pathofexile.com only through deckhost's gate (DECKPAD_POE_GATE)" end
		url = GATE .. "&url=" .. urlEncode(url) .. (background and "&background=1" or "")
	end
	local bodyFile, headFile = os.tmpname(), os.tmpname()
	local cmd = { "curl", "-sS", "-L", "--compressed", "--max-time", "30",
		"-A", shellQuote("Path of Building/" .. tostring(launch.versionNumber)),
		"-D", shellQuote(headFile), "-o", shellQuote(bodyFile), "-w", "'%{http_code}'" }
	for line in (params.header or ""):gmatch("[^\r\n]+") do
		cmd[#cmd + 1] = "-H " .. shellQuote(line)
	end
	local postFile
	if params.body then
		postFile = os.tmpname()
		local f = io.open(postFile, "wb"); f:write(params.body); f:close()
		cmd[#cmd + 1] = "--data-binary @" .. shellQuote(postFile)
	end
	cmd[#cmd + 1] = shellQuote(url)
	local p = io.popen(table.concat(cmd, " ") .. " 2>&1")
	local status = p:read("*a")
	p:close()
	local read = function(path)
		local f = io.open(path, "rb")
		if not f then return "" end
		local s = f:read("*a"); f:close(); os.remove(path); return s
	end
	local body, head = read(bodyFile), read(headFile)
	if postFile then os.remove(postFile) end
	local code = tonumber(status:match("(%d+)$"))
	if code == 429 then
		-- rate limited: say for how long, so the Deck waits instead of asking again
		return body, "Response code: 429 (rate limited, retry after " .. (head:match("[Rr]etry%-[Aa]fter:%s*(%d+)") or "360") .. " s)", head
	end
	if code ~= 200 then return body, (code and code > 0) and ("Response code: " .. code) or ("curl: " .. status), head end
	if #body == 0 then return body, "No data returned", head end
	return body, nil, head
end

function launch:DownloadPage(url, callback, params)
	local body, errMsg, header = download(url, params)
	local err = PCall(callback, { header = header, body = body }, errMsg)
	if err then ConPrintf("download callback: %s", err) end
end

runCallback("OnInit")
runCallback("OnFrame")
if __mainObject__.promptMsg then
	out:write(REPLY, json.encode({ ready = false, error = tostring(__mainObject__.promptMsg) }), "\n")
	os.exit(1)
end

local main = __mainObject__.main

local function build() return main.modes["BUILD"] end

local function frame()
	runCallback("OnFrame")
	if __mainObject__.promptMsg then
		local msg = __mainObject__.promptMsg
		__mainObject__.promptMsg = nil
		fail(msg)
	end
end

local function newBuild(name)
	main:SetMode("BUILD", false, name or "")
	frame()
end

-- ---- what a sheet is made of ---------------------------------------------------------------------

local function tooltipLines(tt)
	local lines = {}
	for _, l in ipairs(tt.lines) do
		if l.text then
			lines[#lines + 1] = { size = l.size, text = l.text }
		elseif l.separatorImage or (l.size and #lines > 0 and lines[#lines].sep == nil) then
			lines[#lines + 1] = { sep = true }
		end
	end
	return lines
end

local function itemTooltip(item, slot)
	local tt = new("Tooltip"):Tooltip()
	build().itemsTab:AddItemTooltip(tt, item, slot)
	return tooltipLines(tt)
end

local function gemInfo(gem)
	local ge = gem.grantedEffect or (gem.gemData and gem.gemData.grantedEffect)
	return {
		name = gem.nameSpec or (ge and ge.name) or "?",
		level = gem.level, quality = gem.quality, enabled = gem.enabled ~= false,
		support = ge and ge.support or false,
		color = gem.color or (gem.gemData and ({ "str", "dex", "int" })[gem.gemData.grantedEffect and gem.gemData.grantedEffect.color or 0]) or nil,
		count = gem.count,
	}
end

local function socketGroups()
	local b = build()
	local list = {}
	for i, g in ipairs(b.skillsTab.socketGroupList) do
		local gems = {}
		for _, gem in ipairs(g.gemList) do gems[#gems + 1] = gemInfo(gem) end
		list[#list + 1] = {
			index = i, label = g.displayLabel or g.label or "", slot = g.slot, enabled = g.enabled ~= false,
			main = i == b.mainSocketGroup, includeInFullDPS = g.includeInFullDPS or false, gems = gems,
			source = g.source,
		}
	end
	return list
end

-- An item as the game copies it (Ctrl+C), from PoB's own lines and rolls: what Awakened PoE Trade's price
-- check takes, so a guide's item can be searched for on the trade site with its filters.
local RARITY_TEXT = { NORMAL = "Normal", MAGIC = "Magic", RARE = "Rare", UNIQUE = "Unique", RELIC = "Unique" }

-- Prefix or suffix, from PoB's own mod data: a mod line with its numbers taken out, to the affix types
-- of the mods that have that line. Awakened PoE Trade only reads mods with the game's advanced
-- descriptions ({ Prefix Modifier }), so the copy carries those headers.
local affixIndex
local function shape(line)
	return (tostring(line):gsub("%(%-?[%d%.]+%-%-?[%d%.]+%)", "#"):gsub("%-?[%d%.]+", "#"):gsub("%s+", " "):lower())
end
local function affixOf(line)
	if not affixIndex then
		affixIndex = {}
		for _, mods in ipairs({ data.itemMods.Item or {}, data.masterMods or {} }) do
			for _, mod in pairs(mods) do
				if mod.type == "Prefix" or mod.type == "Suffix" then
					for _, l in ipairs(mod) do
						local k = shape(l)
						affixIndex[k] = affixIndex[k] or { Prefix = 0, Suffix = 0 }
						affixIndex[k][mod.type] = affixIndex[k][mod.type] + 1
					end
				end
			end
		end
	end
	-- (a few lines are on both kinds of mod, hybrids and special ones: the commoner kind wins)
	local t = affixIndex[shape(line)]
	if not t or t.Prefix == t.Suffix then return nil end
	return t.Prefix > t.Suffix and "Prefix" or "Suffix"
end
local function gameText(item)
	local out = { "Item Class: " .. tostring(item.type or "Item"), "Rarity: " .. (RARITY_TEXT[item.rarity] or "Rare") }
	if item.title then
		out[#out + 1] = item.title
		out[#out + 1] = item.baseName
	else
		out[#out + 1] = (item.namePrefix or "") .. (item.baseName or item.name or "") .. (item.nameSuffix or "")
	end
	local function section(lines, suffix, pick, header)
		local sec = {}
		for _, ml in ipairs(lines or {}) do
			if not ml.disabled then
				local line = (ml.range or ml.corruptedRange) and itemLib.applyRange(ml.line, ml.range or main.defaultItemAffixQuality, ml.valueScalar, ml.corruptedRange) or ml.line
				local tag = pick and pick(ml) or suffix
				local head = header and header(ml)
				if head then sec[#sec + 1] = "{ " .. head .. " }" end
				for l in tostring(line):gmatch("[^\n]+") do
					if not l:match("^%+?0%%? ") then sec[#sec + 1] = l .. (tag and (" (" .. tag .. ")") or "") end
				end
				if head and sec[#sec]:match("^{") then sec[#sec] = nil end
			end
		end
		if #sec > 0 then
			out[#out + 1] = "--------"
			for _, l in ipairs(sec) do out[#out + 1] = l end
		end
	end
	if item.itemLevel then
		out[#out + 1] = "--------"
		out[#out + 1] = "Item Level: " .. item.itemLevel
	end
	section(item.enchantModLines, "enchant")
	section(item.scourgeModLines, "scourge")
	section(item.implicitModLines, "implicit", nil, function() return "Implicit Modifier" end)
	local unique = item.rarity == "UNIQUE" or item.rarity == "RELIC"
	section(item.explicitModLines, nil, function(ml) return ml.fractured and "fractured" or ml.crafted and "crafted" or nil end, function(ml)
		if unique then return "Unique Modifier" end
		local affix = affixOf(ml.line) or "Prefix" -- an unknown line counts as a prefix (APT only uses it for open affixes)
		return (ml.fractured and "Fractured " or ml.crafted and "Master Crafted " or "") .. affix .. " Modifier"
	end)
	if item.corrupted then
		out[#out + 1] = "--------"
		out[#out + 1] = "Corrupted"
	end
	return table.concat(out, "\n")
end

local function items()
	local b = build()
	local list = {}
	for _, slot in ipairs(b.itemsTab.orderedSlots) do
		local item = slot.selItemId ~= 0 and b.itemsTab.items[slot.selItemId] or nil
		if item and not slot.nodeId then
			list[#list + 1] = {
				slot = slot.slotName, label = slot.label, name = item.name, rarity = item.rarity,
				base = item.baseName, tooltip = itemTooltip(item, slot), text = gameText(item),
			}
		end
	end
	-- jewels socketed in the tree
	for nodeId, slot in pairs(b.itemsTab.sockets) do
		local item = slot.selItemId ~= 0 and b.itemsTab.items[slot.selItemId] or nil
		if item and b.spec.allocNodes[nodeId] then
			list[#list + 1] = {
				slot = slot.slotName, label = "Jewel", name = item.name, rarity = item.rarity, base = item.baseName,
				jewel = true, tooltip = itemTooltip(item, slot), text = gameText(item),
			}
		end
	end
	return list
end

local function tree()
	local b = build()
	local spec = b.spec
	local keystones, notables, ascendancy, masteries = {}, {}, {}, {}
	local points = 0
	for _, node in pairs(spec.allocNodes) do
		if node.ascendancyName then
			if not node.isAscendancyStart and node.type ~= "ClassStart" and (node.isNotable or node.type == "Notable") then
				ascendancy[#ascendancy + 1] = node.dn
			end
		elseif node.type == "Keystone" then
			keystones[#keystones + 1] = node.dn
		elseif node.type == "Notable" then
			notables[#notables + 1] = node.dn
		elseif node.type == "Mastery" and spec.masterySelections[node.id] then
			local effect = spec.tree.masteryEffects[spec.masterySelections[node.id]]
			masteries[#masteries + 1] = { name = node.dn, effect = effect and table.concat(effect.sd, " / ") or "" }
		end
		if node.type ~= "ClassStart" and node.type ~= "AscendClassStart" and not node.ascendancyName then
			points = points + 1
		end
	end
	table.sort(keystones); table.sort(notables); table.sort(ascendancy)
	local used, ascUsed, sec = spec:CountAllocNodes()
	-- Every tree of the build as the official site's link (what exile-leveling's tree viewer reads), with
	-- its version: the Deck draws them and compares the guide's with yours.
	local specs = {}
	for i, s in ipairs(b.treeTab.specList) do
		local ok, url = pcall(s.EncodeURL, s, "https://www.pathofexile.com/passive-skill-tree/")
		local n = 0
		for _, node in pairs(s.allocNodes) do
			if node.type ~= "ClassStart" and node.type ~= "AscendClassStart" and not node.ascendancyName then n = n + 1 end
		end
		specs[#specs + 1] = { id = i, title = s.title or ("Tree " .. i), version = s.treeVersion, url = ok and url or nil, points = n, active = i == b.treeTab.activeSpec }
	end
	return { keystones = keystones, notables = notables, ascendancy = ascendancy, masteries = masteries,
		points = used or points, ascendancyPoints = ascUsed, treeVersion = spec.treeVersion, specs = specs }
end

local function sets()
	local b = build()
	local specs, skillSets, itemSets = {}, {}, {}
	for i, s in ipairs(b.treeTab.specList) do
		specs[#specs + 1] = { id = i, title = s.title or ("Tree " .. i), active = i == b.treeTab.activeSpec }
	end
	for _, id in ipairs(b.skillsTab.skillSetOrderList or {}) do
		local s = b.skillsTab.skillSets[id]
		skillSets[#skillSets + 1] = { id = id, title = s.title or ("Skill set " .. id), active = id == b.skillsTab.activeSkillSetId }
	end
	for _, id in ipairs(b.itemsTab.itemSetOrderList or {}) do
		local s = b.itemsTab.itemSets[id]
		itemSets[#itemSets + 1] = { id = id, title = s.title or ("Item set " .. id), active = id == b.itemsTab.activeItemSetId }
	end
	-- PoB's loadouts: a tree, item, skill and config set that belong together (same name, or a {tag} in
	-- each title), as its Loadouts list offers them; one is active when all four of its sets are.
	local loadouts = {}
	local drop = b.controls and b.controls.buildLoadouts
	if b.SyncLoadouts and b.GetLoadoutByName and drop then
		pcall(function() b:SyncLoadouts() end)
		for _, name in ipairs(drop.list or {}) do
			if type(name) == "string" and not name:find("^%^7%^7") and name ~= "No Loadouts" then
				local ok, l = pcall(function() return b:GetLoadoutByName(name) end)
				if ok and l and l.specId then
					local on = l.specId == b.treeTab.activeSpec and (not l.itemSetId or l.itemSetId == b.itemsTab.activeItemSetId)
						and (not l.skillSetId or l.skillSetId == b.skillsTab.activeSkillSetId)
						and (not l.configSetId or not b.configTab.activeConfigSetId or l.configSetId == b.configTab.activeConfigSetId)
					loadouts[#loadouts + 1] = { id = name, title = name, active = on }
				end
			end
		end
	end
	return { specs = specs, skillSets = skillSets, itemSets = itemSets, loadouts = loadouts }
end

local function stats()
	local b = build()
	local rows = {}
	for _, r in ipairs(b.controls.statBox.list) do
		rows[#rows + 1] = { r[1], r[2] }
	end
	return rows, b.controls.warnings.lines or {}
end

local function sheet()
	local b = build()
	local rows, warnings = stats()
	local notes = b.notesTab and b.notesTab.controls and b.notesTab.controls.edit and b.notesTab.controls.edit.buf or ""
	return {
		name = b.buildName, className = b.spec.curClassName, ascendancy = b.spec.curAscendClassName,
		level = b.characterLevel, mainSocketGroup = b.mainSocketGroup,
		stats = rows, warnings = warnings, skills = socketGroups(), items = items(), tree = tree(),
		sets = sets(), notes = notes, bandit = b.configTab.input.bandit,
		pantheon = { b.configTab.input.pantheonMajorGod, b.configTab.input.pantheonMinorGod },
	}
end

-- ---- requests ---------------------------------------------------------------------------------------

local REALMS = {
	pc = { realmCode = "pc", hostName = "https://www.pathofexile.com/" },
	xbox = { realmCode = "xbox", hostName = "https://www.pathofexile.com/" },
	sony = { realmCode = "sony", hostName = "https://www.pathofexile.com/" },
}

local handlers = {}
local lastImport -- {account, char, realm}: for refreshing the same character

-- A character, through PoB's own account-name import (public profiles).
function handlers.import(req)
	local realm = REALMS[req.realm or "pc"] or REALMS.pc
	local body, err = download(realm.hostName .. "character-window/get-characters?accountName=" ..
		req.account:gsub("#", "%%23") .. "&realm=" .. realm.realmCode)
	if err then fail("couldn't list the characters (" .. err .. "): is the profile's Characters tab public?") end
	local chars = json.decode(body)
	if type(chars) ~= "table" or chars.error then fail("couldn't list the characters: " .. body:sub(1, 200)) end
	local char
	for _, c in ipairs(chars) do
		if c.name:lower() == req.character:lower() then char = c end
	end
	if not char then fail("no character " .. req.character .. " on " .. req.account) end

	-- Into a build (its config, its other sets stay: PoB's "import into this build"), or a new one.
	local base = req.base and decodeBuild(req.base)
	local mainSkill -- the base build's main skill, by name: the character's groups come in its own order
	if base then
		main:SetMode("BUILD", false, req.baseName or "", base)
		frame()
		local g = build().skillsTab.socketGroupList[build().mainSocketGroup]
		for _, gem in ipairs(g and g.gemList or {}) do
			local ge = gem.grantedEffect or (gem.gemData and gem.gemData.grantedEffect)
			if not (ge and ge.support) and gem.enabled ~= false then mainSkill = mainSkill or gem.nameSpec end
		end
	else
		newBuild(req.account:gsub("#%d+$", "") .. " - " .. char.name)
	end
	local tab = build().importTab
	-- PoB's import checkboxes: replace the items, skills and tree jewels with the character's.
	if tab.controls.siteCharImportItemsClearItems then tab.controls.siteCharImportItemsClearItems.state = true end
	if tab.controls.siteCharImportItemsClearSkills then tab.controls.siteCharImportItemsClearSkills.state = true end
	if tab.controls.siteCharImportTreeClearJewels then tab.controls.siteCharImportTreeClearJewels.state = true end
	if tab.controls.siteCharImportItemsIgnoreWeaponSwap then tab.controls.siteCharImportItemsIgnoreWeaponSwap.state = false end
	tab.controls.siteAccountName:SetText(req.account)
	tab.controls.siteCharSelect.list = { { label = char.name, char = char } }
	tab.controls.siteCharSelect.selIndex = 1
	tab.lastLeague = char.league
	local before = tab.charImportStatus
	tab:DownloadPassiveTree(realm)
	if tab.charImportStatus and tab.charImportStatus:find("^%^") and tab.charImportStatus ~= before then
		fail(tab.charImportStatus:gsub("%^x%x%x%x%x%x%x", ""):gsub("%^%d", ""))
	end
	tab:DownloadItems(realm)
	if tab.charImportStatus and tab.charImportStatus:find("rror") then
		fail(tab.charImportStatus:gsub("%^x%x%x%x%x%x%x", ""):gsub("%^%d", ""))
	end
	if base then
		local found
		for i, g in ipairs(build().skillsTab.socketGroupList) do
			for _, gem in ipairs(g.gemList) do
				if not found and mainSkill and gem.nameSpec == mainSkill then found = i end
			end
		end
		if found then build().mainSocketGroup = found else tab:GuessMainSocketGroup() end
		build().buildFlag = true
	end
	frame()
	lastImport = { account = req.account, char = char, realm = realm }
	local s = sheet()
	s.character = { name = char.name, league = char.league, class = char.class, level = char.level }
	return s
end

-- A build as PoB's XML, from XML, a build code, or a link to one of the sites PoB imports from.
function decodeBuild(src)
	if type(src) ~= "table" then fail("a build is {xml} or {code}") end
	if src.xml then return src.xml end
	if not src.code then return nil end
	local code = src.code:gsub("%s", "")
	local link = code:match("^https?://")
	if link then
		local site
		for _, s in ipairs(buildSites.websiteList) do
			if code:match(s.matchURL) then site = s; break end
		end
		if not site then fail("PoB doesn't import from that site") end
		local okd, body
		buildSites.DownloadBuild(code, site, function(ok, data) okd, body = ok, data end)
		if not okd then fail("couldn't download the build (" .. tostring(body) .. ")") end
		code = body:gsub("%s", "")
	end
	local raw = common.base64.decode(code:gsub("-", "+"):gsub("_", "/"))
	local xml = raw and Inflate(raw)
	if not xml or #xml == 0 or not xml:find("<PathOfBuilding") then fail("that isn't a PoB build code") end
	return xml
end

-- A build: {xml} or {code} (a code or a link).
function handlers.load(req)
	local xml = decodeBuild(req)
	if not xml then fail("load needs xml or code") end
	main:SetMode("BUILD", false, req.name or "", xml)
	frame()
	return sheet()
end

-- Switch what's active: a loadout, tree, skill set, item set, main skill, character level.
function handlers.select(req)
	local b = build()
	if req.loadout and b.GetLoadoutByName then
		local l = b:GetLoadoutByName(req.loadout)
		if not l or not l.specId then fail("no loadout " .. tostring(req.loadout)) end
		b:SetActiveLoadout(l)
	end
	if req.spec then b.treeTab:SetActiveSpec(req.spec) end
	if req.skillSet then b.skillsTab:SetActiveSkillSet(req.skillSet) end
	if req.itemSet then b.itemsTab:SetActiveItemSet(req.itemSet) end
	if req.mainSocketGroup then b.mainSocketGroup = req.mainSocketGroup end
	if req.level then
		b.characterLevel = req.level
		b.characterLevelAutoMode = false
		if b.controls.characterLevel then b.controls.characterLevel:SetText(tostring(req.level)) end
	end
	b.buildFlag = true
	frame()
	return sheet()
end

function handlers.sheet() return sheet() end

-- The imported character again, into the build as it is now (its config, main skill and other sets
-- stay): {what = "items"} downloads only the gear and skills (pathofexile.com allows more of those),
-- "all" the passive tree too.
function handlers.refresh(req)
	if not lastImport then fail("nothing imported to refresh") end
	local tab = build().importTab
	tab.controls.siteAccountName:SetText(lastImport.account)
	tab.controls.siteCharSelect.list = { { label = lastImport.char.name, char = lastImport.char } }
	tab.controls.siteCharSelect.selIndex = 1
	tab.lastLeague = lastImport.char.league
	if tab.controls.siteCharImportItemsClearItems then tab.controls.siteCharImportItemsClearItems.state = true end
	if tab.controls.siteCharImportItemsClearSkills then tab.controls.siteCharImportItemsClearSkills.state = true end
	if tab.controls.siteCharImportTreeClearJewels then tab.controls.siteCharImportTreeClearJewels.state = true end
	local main = build().mainSocketGroup
	local g = build().skillsTab.socketGroupList[main]
	local mainSkill
	for _, gem in ipairs(g and g.gemList or {}) do
		local ge = gem.grantedEffect or (gem.gemData and gem.gemData.grantedEffect)
		if not (ge and ge.support) and gem.enabled ~= false then mainSkill = mainSkill or gem.nameSpec end
	end
	tab.charImportStatus = nil
	if req.what == "all" then tab:DownloadPassiveTree(lastImport.realm) end
	tab:DownloadItems(lastImport.realm)
	if tab.charImportStatus and tab.charImportStatus:find("rror") then
		fail(tab.charImportStatus:gsub("%^x%x%x%x%x%x%x", ""):gsub("%^%d", ""))
	end
	for i, grp in ipairs(build().skillsTab.socketGroupList) do
		for _, gem in ipairs(grp.gemList) do
			if mainSkill and gem.nameSpec == mainSkill then build().mainSocketGroup = i; mainSkill = nil end
		end
	end
	build().buildFlag = true
	frame()
	local s = sheet()
	s.character = { name = lastImport.char.name, league = lastImport.char.league, class = lastImport.char.class, level = lastImport.char.level }
	return s
end

-- PoB's Configuration tab: the options it shows for this build (its own visibility rules: a skill's,
-- a condition's), by section, with their values; {var, value} sets one first and recalculates.
local CONFIG_TYPES = { check = true, count = true, integer = true, countAllowZero = true, float = true, list = true }
function handlers.config(req)
	local b = build()
	local tab = b.configTab
	local set = tab.configSets[tab.activeConfigSetId]
	local varList = require("Modules.ConfigOptions")
	-- {var, value} or {set = {var = value, ...}} (changes kept by the Deck, put back after a load).
	local changes = req.set or {}
	if req.var then changes[req.var] = req.value == nil and json.null or req.value end
	local any = false
	for var, value in pairs(changes) do
		if value == json.null then value = nil end
		local data
		for _, v in ipairs(varList) do if v.var == var then data = v end end
		if data and CONFIG_TYPES[data.type] then
			any = true
			local control = tab.varControls[var]
			if data.type == "check" then
				value = value and true or false
				if control then control.state = value end
			elseif data.type == "list" then
				for i, item in ipairs(data.list) do
					if item.val == value then if control then control.selIndex = i end end
				end
			else
				value = tonumber(value)
				if control and control.SetText then control:SetText(value and tostring(value) or "") end
			end
			set.input[var] = value
		elseif req.var then
			fail("no such option " .. tostring(var))
		end
	end
	if any then
		tab:BuildModList()
		b.buildFlag = true
		frame()
	end
	local sections, cur = {}, nil
	for _, v in ipairs(varList) do
		if v.section then
			cur = { name = v.section, options = {} }
			sections[#sections + 1] = cur
		elseif cur and v.var and CONFIG_TYPES[v.type] then
			local control = tab.varControls[v.var]
			local okShown, shown = pcall(function()
				if not control then return false end
				if type(control.shown) == "function" then return control.shown() end
				return control.shown ~= false
			end)
			if okShown and shown then
				local opt = { var = v.var, type = v.type, label = StripEscapes(tostring(v.label or v.var)):gsub(":$", ""),
					value = set.input[v.var], default = tab:GetDefaultState(v.var, type(set.input[v.var])),
					placeholder = set.placeholder[v.var] }
				if v.type == "list" then
					opt.list = {}
					for _, item in ipairs(v.list) do opt.list[#opt.list + 1] = { val = item.val, label = StripEscapes(tostring(item.label)) } end
				end
				cur.options[#cur.options + 1] = opt
			end
		end
	end
	local out = {}
	for _, sec in ipairs(sections) do if #sec.options > 0 then out[#out + 1] = sec end end
	return { sections = out, sheet = sheet() }
end

-- A build's XML from a code or a link (PoB's own link download), without loading it.
function handlers.decode(req)
	local xml = decodeBuild(req)
	if not xml then fail("decode needs a code") end
	return { xml = xml }
end

-- PoB's tooltip for an item copied in the game: its mods, then what equipping it would change.
function handlers.compare(req)
	-- as when you paste an item into PoB (ItemsTab:CreateDisplayItemFromRaw with normalise)
	local item = new("Item"):Item(req.text)
	if not item.base then fail("PoB doesn't know this item") end
	build().itemsTab:CopyAnointsAndEldritchImplicits(item, main.migrateEldritchImplicits, false)
	item:NormaliseQuality()
	item:BuildModList()
	local lines = itemTooltip(item)
	local from
	for i, l in ipairs(lines) do
		if l.text and l.text:find("Equipping this item in") or (l.text and l.text:find("^%^7Allocating")) then
			from = from or i
		end
	end
	-- PoB adds nothing when equipping changes nothing: say which, so the Deck can.
	local why
	if not from then
		local slots, same = {}, nil
		local tab = build().itemsTab
		for slotName, slot in pairs(tab.slots) do
			if tab:IsItemValidForSlot(item, slotName) and not slot.inactive and (not slot.weaponSet or slot.weaponSet == (tab.activeItemSet.useSecondWeaponSet and 2 or 1)) and slot.shown() then
				slots[#slots + 1] = slot.label or slotName
				local eq = tab.items[slot.selItemId]
				if eq and eq.name == item.name then same = slot.label or slotName end
			end
		end
		table.sort(slots)
		why = same and { same = same } or (#slots == 0 and { noSlot = true } or { noChange = slots })
	end
	return { name = item.name, rarity = item.rarity, lines = lines, compareFrom = from, why = why }
end

-- A tree spec's allocated nodes, for following a leveling build.
-- The build as a PoB file, so deckhost can give a restarted worker its build back without asking
-- pathofexile.com again (an import is three requests to it).
function handlers.xml()
	local b = build()
	if not b then fail("no build") end
	return { xml = b:SaveDB("deckpad"), name = b.buildName }
end

function handlers.ping() return { version = launch.versionNumber, build = build() and build().buildName } end

out:write(REPLY, json.encode({ ready = true, version = launch.versionNumber }), "\n")

for line in io.stdin:lines() do
	local ok, req = pcall(json.decode, line)
	local reply
	if not ok or type(req) ~= "table" then
		reply = { error = "bad request" }
	else
		local h = handlers[req.cmd]
		if not h then
			reply = { id = req.id, error = "unknown command " .. tostring(req.cmd) }
		else
			local t0 = now()
			background = req.background == true
			local okh, res = xpcall(h, function(e)
				if type(e) == "table" and e.user then return { msg = e.user } end
				return { msg = tostring(e), trace = debug.traceback() }
			end, req)
			if okh then
				reply = { id = req.id, result = res, ms = now() - t0 }
			else
				reply = { id = req.id, error = res.msg, trace = res.trace }
			end
		end
	end
	local okj, text = pcall(json.encode, reply, { exception = function() return "null" end })
	if not okj then text = json.encode({ id = reply.id, error = "couldn't encode the reply: " .. tostring(text) }) end
	out:write(REPLY, text, "\n")
end
