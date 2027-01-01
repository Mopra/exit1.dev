// Run with: node --test src/lib/__tests__/site-list-types.test.ts
// A sheet from UptimeRobot with a type column. A ping or port row that turns
// into a website check reports a healthy server as down.
import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { registerHooks } from "node:module"

import { isList, listSummary, readSiteList, retryLine } from "../site-list.ts"

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (specifier.startsWith(".")) return next(`${specifier}.ts`, context)
      throw error
    }
  },
})
const serverConfig = "../../../functions/src/config.ts"
const { CONFIG } = await import(serverConfig)

const TITLES = "Type,URL/IP,Friendly Name,Port"
const read = (rows: string, titles = TITLES) => {
  const list = readSiteList(`${titles}\n${rows}`)
  return [
    ...list.sites.map((s) => `${s.type} ${s.url} (${s.name})`),
    ...list.wrong.map((w) => `not read: ${w.address} | ${w.reason}`),
  ]
}
const KEYWORD = "Keyword rules do not come along. Add this one by hand."

test("each UptimeRobot type becomes the right check, or is shown with a reason", () => {
  for (const [row, result] of [
    ["HTTP,https://acme.dk/a,Shop,", "website https://acme.dk/a (Shop)"],
    ["HTTP(s),https://acme.dk,Shop,", "website https://acme.dk (Shop)"],
    [",acme.dk,Shop,", "website https://acme.dk (Shop)"],
    ["Ping,server.acme.dk,Server,", "ping ping://server.acme.dk (Server)"],
    ["ping,93.184.216.34,,", "ping ping://93.184.216.34 (93.184.216.34)"],
    ["Ping,https://acme.dk/,Server,", "ping ping://acme.dk (Server)"],
    ["Port,db.acme.dk,Database,5432", "tcp tcp://db.acme.dk:5432 (Database)"],
    ["Port,db.acme.dk:5432,Database,", "tcp tcp://db.acme.dk:5432 (Database)"],
    ["Port,db.acme.dk:5432,Database,5432", "tcp tcp://db.acme.dk:5432 (Database)"],
    ["UDP,ns.acme.dk,Names,53", "udp udp://ns.acme.dk:53 (Names)"],
    ["Port,db.acme.dk,Database,", "not read: Port \u00b7 Database \u00b7 db.acme.dk | Add the port, like db.example.com:5432."],
    ["Port,db.acme.dk,Database,abc", "not read: Port \u00b7 Database \u00b7 db.acme.dk | Add the port, like db.example.com:5432."],
    ["Port,db.acme.dk:5432,Database,3306", "not read: Port \u00b7 Database \u00b7 db.acme.dk | It has two ports, 5432 and 3306. Write the right one."],
    ["Ping,server,Server,", "not read: Ping \u00b7 Server \u00b7 server | This name can't be found from the internet. Use the full host name."],
    ["Keyword,https://acme.dk,Shop,", `not read: Keyword \u00b7 Shop \u00b7 https://acme.dk | ${KEYWORD}`],
    ["API,https://acme.dk/v1,Api,", "not read: API \u00b7 Api \u00b7 https://acme.dk/v1 | Rules for the JSON answer do not come along. Add this one by hand."],
    ["Heartbeat,https://heartbeat.uptimerobot.com/m1,Nightly job,", "not read: Heartbeat \u00b7 Nightly job \u00b7 https://heartbeat.uptimerobot.com/m1 | A heartbeat needs a new ping address in your job. Add it with Add Check."],
    ["Heartbeat,,Nightly job,", "not read: Heartbeat \u00b7 Nightly job | A heartbeat needs a new ping address in your job. Add it with Add Check."],
    ["DNS,acme.dk,Names,", "not read: DNS \u00b7 Names \u00b7 acme.dk | DNS checks can't be imported yet. Add it with Add Check."],
  ]) assert.deepEqual(read(row), [result], row)
})

test("a host is never cut out of a cell that holds more", () => {
  for (const host of ["a.acme.dk b.acme.dk", "a.acme.dk/ b.acme.dk", "a.acme.dk;b.acme.dk", "user:pw@a.acme.dk"]) {
    assert.match(read(`Ping,"${host}",Server,`).join(), /^not read: Ping/, host)
  }
  assert.match(read("Ping,a.acme.dk,Server,,b.acme.dk").join(), /^not read: Ping/)
})

test("other separators and other titles", () => {
  assert.deepEqual(read("Ping\tServer\ta.acme.dk\nKeyword\tShop\tacme.dk", "Monitor Type\tName\tURL"),
    ["ping ping://a.acme.dk (Server)", `not read: Keyword \u00b7 Shop \u00b7 acme.dk | ${KEYWORD}`])
  // The type does not have to be the first column.
  assert.match(read("Server,a.acme.dk,Ping,b.acme.dk", "Name,URL,Type").join(), /^not read: Ping \u00b7 Server, a\.acme\.dk, Ping, b\.acme\.dk/)
  assert.deepEqual(read("port;db.acme.dk;DB;5432", "type;url_ip;friendly_name;port"), ["tcp tcp://db.acme.dk:5432 (DB)"])
})

test("a type column about something else changes nothing", () => {
  assert.deepEqual(read("Website,acme.dk,Acme\nShop,beta.dk,Beta", "Type,URL,Name"),
    ["website https://acme.dk (Acme)", "website https://beta.dk (Beta)"])
})

test("Fix and try again never turns a row that stayed behind into a website", () => {
  const first = readSiteList(`${TITLES}\nKeyword,https://acme.dk,Shop,\nHeartbeat,https://hb.acme.dk/x,Job,\nPort,db.acme.dk,DB,\nPing,a.dk b.dk,S,\nPing,a.dk,S,,b.dk\nAPI,https://acme.dk/v1,A,`)
  const again = readSiteList(first.wrong.map((w) => w.address).join("\n"))
  assert.deepEqual(again.sites, [])
  assert.deepEqual(again.wrong, first.wrong)
  // On its own it is no address either.
  for (const { address } of first.wrong) {
    assert.equal(isList(readSiteList(address)), true, address)
    assert.deepEqual(readSiteList(address).sites, [], address)
  }
  // The port can be written in.
  assert.deepEqual(readSiteList("Port \u00b7 db.acme.dk:5432\nlast.dk").sites[0], { url: "tcp://db.acme.dk:5432", type: "tcp", name: "db.acme.dk" })
})

test("a check the server refused reads back as the same check", () => {
  for (const site of readSiteList(`${TITLES}\nPing,a.acme.dk,Server,\nPort,db.acme.dk,"DB, main",5432\nUDP,ns.acme.dk,,53`).sites) {
    assert.deepEqual(readSiteList(`${retryLine(site)}\nlast.dk`).sites[0], site)
  }
})

test("random sheets: only HTTP rows become websites, every row is accounted for", () => {
  let seed = 20270102
  const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max
  const pick = <T>(from: T[]): T => from[random(from.length)]
  const types = ["HTTP", "Ping", "Port", "UDP", "Keyword", "Heartbeat", "DNS", "API", "Odd"]
  for (let i = 0; i < 5_000; i++) {
    const separator = pick([",", ";", "\t"])
    const rows = Array.from({ length: 1 + random(5) }, (_, n) => ({
      type: pick(types), host: `h${n}.acme.dk`, tail: pick(["", "", "/shop", ":8080", " x.dk", "/a b"]), scheme: pick(["", "https://"]), port: pick(["", "53", "5432", "x"]), name: pick(["", "Shop", "Hotels.com"]),
    }))
    const pasted = [["Type", "URL/IP", "Friendly Name", "Port"], ...rows.map((r) => [r.type, r.scheme + r.host + r.tail, r.name, r.port]), ["HTTP", "last.dk", "", ""]].map((cells) => cells.join(separator)).join("\n")
    const list = readSiteList(pasted)
    for (const row of rows) {
      const site = list.sites.filter((s) => s.url.includes(row.host))
      const left = list.wrong.filter((w) => w.address.includes(row.host))
      assert.equal(site.length + left.length, 1, `${JSON.stringify(pasted)} ${row.host}`)
      const wanted = { HTTP: "website", Ping: "ping", Port: "tcp", UDP: "udp" }[row.type]
      for (const s of site) {
        assert.equal(s.type, wanted, JSON.stringify(pasted))
        assert.deepEqual(CONFIG.validateUrl(s.url, s.type), { valid: true }, s.url)
      }
    }
    const again = readSiteList(list.wrong.filter((w) => !w.address.startsWith("HTTP")).map((w) => w.address).join("\n"))
    assert.deepEqual(again.sites, [], JSON.stringify(pasted))
  }
})

const show = (pasted: string) => {
  const list = readSiteList(pasted)
  return [
    ...list.sites.map((s) => `${s.type} ${s.url} (${s.name})`),
    ...list.wrong.map((w) => `not read: ${w.address}`),
  ]
}

test("API, DNS or Hosting in an ordinary client sheet makes no monitor list of it", () => {
  assert.deepEqual(show("Type,URL,Name\nApp,app.acme.dk,App\nAPI,api.acme.dk,Api\nMarketing,acme.dk,Site"),
    ["website https://app.acme.dk (App)", "website https://api.acme.dk (Api)", "website https://acme.dk (Site)"])
  assert.deepEqual(show("Client,Type,Website\nAcme,Hosting,acme.dk\nBeta,DNS,beta.dk\nGamma,Website,gamma.dk"),
    ["website https://acme.dk (Acme)", "website https://beta.dk (Beta)", "website https://gamma.dk (Gamma)"])
  // One ping or port row among them is held to its type. The others are not touched.
  assert.deepEqual(show("Client,Type,Website\nAcme,Hosting,acme.dk\nBeta,API,beta.dk\nGamma,Ping,gamma.dk\nDelta,Port,delta.dk"),
    ["website https://acme.dk (Acme)", "website https://beta.dk (Beta)", "ping ping://gamma.dk (Gamma)", "not read: Port \u00b7 Delta \u00b7 delta.dk"])
})

test("two address columns: a monitor row is never given the wrong host", () => {
  const titles = "Type,Name,Website,Host,Port"
  assert.deepEqual(read("Port,DB,https://acme.dk,db.acme.dk,5432\nPing,Srv,acme.dk,srv.acme.dk,", titles), [
    "not read: Port \u00b7 DB \u00b7 https://acme.dk, db.acme.dk | More than one cell can be the address. Write only the right one.",
    "not read: Ping \u00b7 Srv \u00b7 acme.dk, srv.acme.dk | More than one cell can be the address. Write only the right one.",
  ])
  // One of the two is empty, or both say the same.
  assert.deepEqual(read("Port,DB,,db.acme.dk,5432\nPing,Srv,https://acme.dk,acme.dk,", titles), ["tcp tcp://db.acme.dk:5432 (DB)", "ping ping://acme.dk (Srv)"])
  assert.deepEqual(read("Port,DB,db.acme.dk,db.acme.dk:5432,", titles), ["tcp tcp://db.acme.dk:5432 (DB)"])
  assert.match(read("Port,DB,db.acme.dk:1,db.acme.dk:5432,", titles).join(), /^not read: Port/)
  // An address in another column is shown.
  assert.deepEqual(show("Type,URL,Backup\nPing,a.acme.dk,b.acme.dk"), ["ping ping://a.acme.dk (a.acme.dk)", "not read: b.acme.dk"])
})

test("the type in front of a line counts, however it is written", () => {
  for (const [line, result] of [
    ["port \u00b7 db.acme.dk:5432", "tcp tcp://db.acme.dk:5432 (db.acme.dk)"],
    ["TCP \u00b7 db.acme.dk:22", "tcp tcp://db.acme.dk:22 (db.acme.dk)"],
    ["Port\u00b7 db.acme.dk:22", "tcp tcp://db.acme.dk:22 (db.acme.dk)"],
    ["Port\u00b7db.acme.dk:22", "tcp tcp://db.acme.dk:22 (db.acme.dk)"],
    ["Port: db.acme.dk:22", "tcp tcp://db.acme.dk:22 (db.acme.dk)"],
    ["Port - db.acme.dk:5432", "tcp tcp://db.acme.dk:5432 (db.acme.dk)"],
    ["ICMP \u00b7 a.acme.dk", "ping ping://a.acme.dk (a.acme.dk)"],
    ["- Ping \u00b7 a.acme.dk", "ping ping://a.acme.dk (a.acme.dk)"],
    ["Port \u00b7 DB \u00b7 db.acme.dk:5432", "tcp tcp://db.acme.dk:5432 (DB)"],
    ["ping://a.acme.dk", "ping ping://a.acme.dk (a.acme.dk)"],
    ["Website \u00b7 https://acme.dk", "website https://acme.dk (acme.dk)"],
    ["Website \u00b7 https://acme.dk, Acme", "website https://acme.dk (Acme)"],
    ["Port-au-Prince, pap.ht", "website https://pap.ht (Port-au-Prince)"],
    ["Ping Pong Club, pong.dk", "website https://pong.dk (Ping Pong Club)"],
    ["API: https://api.acme.dk", "website https://api.acme.dk (API)"],
    ["Acme \u00b7 https://acme.dk", "website https://acme.dk (Acme \u00b7)"],
  ]) assert.deepEqual(show(`${line}\nlast.dk`).filter((l) => !l.includes("last.dk")), [result], line)
  for (const line of ["Port\u00b7 x:22", "Port: x:22", "Port - x:5432", "TCP \u00b7 x:22", "ICMP \u00b7 x", "- Ping \u00b7 x"]) {
    assert.deepEqual(readSiteList(`${line}\nlast.dk`).sites.map((s) => s.url), ["https://last.dk"], line)
    assert.equal(readSiteList(line).sites.length, 0, line)
  }
  // Also when it is all there is in the field.
  assert.equal(isList(readSiteList("Port\u00b7db.acme.dk:22")), true)
})

test("rows without their titles, or with a line above them", () => {
  for (const [pasted, ...result] of [
    ["Ping,s.acme.dk,Server", "ping ping://s.acme.dk (Server)"],
    ["Ping\tServer\ts.acme.dk\t300", "ping ping://s.acme.dk (Server)"],
    ['"Ping";"s.acme.dk";"Server"', "ping ping://s.acme.dk (Server)"],
    ["Port,db.acme.dk:5432,DB", "tcp tcp://db.acme.dk:5432 (DB)"],
    ["UDP,ns.acme.dk:53,Names", "udp udp://ns.acme.dk:53 (Names)"],
    // 5432 could be the interval too.
    ["Port,db.acme.dk,DB,5432", "not read: Port \u00b7 DB \u00b7 db.acme.dk"],
    ["Keyword,acme.dk,Shop", "not read: Keyword \u00b7 Shop \u00b7 acme.dk"],
    ["Ping,a.acme.dk,b.acme.dk", "not read: Ping \u00b7 a.acme.dk, b.acme.dk"],
    ["My monitors\nType,URL/IP,Friendly Name\nPing,s.acme.dk,Server\nHTTP,acme.dk,Shop", "ping ping://s.acme.dk (Server)", "website https://acme.dk (Shop)", "not read: My monitors"],
    ["Type,Name,IP\nPing,Server,93.184.216.34", "ping ping://93.184.216.34 (Server)"],
    ["Type,Monitor URL,Name\nPing,s.acme.dk,Server\nHTTP,acme.dk,Shop", "ping ping://s.acme.dk (Server)", "website https://acme.dk (Shop)"],
  ]) assert.deepEqual(show(pasted), result, pasted)
})

test("more ways to write a type", () => {
  assert.deepEqual(show("Type,URL,Name\nPing monitor,s.acme.dk,S\nPort monitoring,db.acme.dk:22,D\nKeyword check,acme.dk,K"),
    ["ping ping://s.acme.dk (S)", "tcp tcp://db.acme.dk:22 (D)", "not read: Keyword \u00b7 K \u00b7 acme.dk"])
  assert.deepEqual(show("Protocol,Host,Port\nTCP,db.acme.dk,5432\nUDP,ns.acme.dk,53"), ["tcp tcp://db.acme.dk:5432 (db.acme.dk)", "udp udp://ns.acme.dk:53 (ns.acme.dk)"])
  assert.deepEqual(show("Type,Protocol,Host,Port\nServer,TCP,db.acme.dk,5432"), ["tcp tcp://db.acme.dk:5432 (db.acme.dk)"])
})

test("our own CSV format is read at least as before", () => {
  assert.deepEqual(show([
    "name,url,type", "Feed,wss://ws.acme.dk/feed,websocket", "Bare,ws2.acme.dk,websocket", "Api,https://acme.dk/v1,rest_endpoint",
    "Old,https://old.acme.dk,redirect", "Site,https://acme.dk,website", "Srv,ping://s.acme.dk,ping", "DB,tcp://db.acme.dk:5432,tcp", 'Two,"wss://ws.acme.dk/a,b",websocket',
  ].join("\n")), [
    "websocket wss://ws.acme.dk/feed (Feed)", "websocket wss://ws2.acme.dk (Bare)", "website https://acme.dk/v1 (Api)", "website https://old.acme.dk (Old)",
    "website https://acme.dk (Site)", "ping ping://s.acme.dk (Srv)", "tcp tcp://db.acme.dk:5432 (DB)", "websocket wss://ws.acme.dk/a,b (Two)",
  ])
})

test("ports: in brackets, out of range", () => {
  assert.deepEqual(read("UDP,[2001:4860::8888]:53,N,53"), ["udp udp://[2001:4860::8888]:53 (N)"])
  assert.match(read("UDP,[2001:4860::8888]:53,N,80").join(), /It has two ports, 53 and 80/)
  assert.deepEqual(read("UDP,[2001:4860::53]:53,N,80"), ["not read: UDP \u00b7 N \u00b7 [2001:4860::53] | It has two ports, 53 and 80. Write the right one."])
  for (const row of ["Port,db.acme.dk,DB,99999", "Port,db.acme.dk:99999,DB,"]) {
    assert.deepEqual(read(row), ["not read: Port \u00b7 DB \u00b7 db.acme.dk:99999 | There is no port 99999. A port is a number from 1 to 65535."])
  }
})

test("a kind that does not come along is not called unreadable", () => {
  const list = readSiteList(`${TITLES}\nHTTP,acme.dk,,\nKeyword,acme.dk,Shop,\nHeartbeat,,Job,\nPort,db.acme.dk,DB,`)
  assert.equal(listSummary(list), "1 site found, 2 do not come along, 1 looks wrong")
  assert.deepEqual(list.wrong.map((w) => Boolean(w.understood)), [true, true, false])
})

test("a site with a type for a name comes back as the same site", () => {
  for (const name of ["Ping", "Port", "Keyword"]) {
    assert.deepEqual(readSiteList(`${retryLine({ url: "https://acme.dk", name })}\nlast.dk`).sites[0], { url: "https://acme.dk", type: "website", name })
  }
})

/** Lists and sheets of clients, with nothing in them that is a kind of monitor. */
function* ordinarySheets(count: number) {
  let seed = 20270103
  const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max
  const pick = <T>(from: T[]): T => from[random(from.length)]
  const titles: Record<string, string[]> = {
    Type: ["Website", "Shop", "API", "DNS", "Hosting", "App", "Domain", "SSL", "", "WordPress", "HTTP"],
    Protocol: ["https", "http", "HTTPS", ""],
    Name: ["Acme", "Hotels.com", "Ping Pong", "Port-au-Prince", "", "Dr.Smith", "Beta A/S"],
    Client: ["Acme Ltd", "API", "", "DNS Group"],
    Website: ["acme.dk", "https://beta.com/shop", "www.gamma.co.uk", "https://zeta.pl/7,1.html", "", "93.184.216.34", "not yet"],
    URL: ["https://acme.dk", "delta.dk/a?b=c", "http://eps.com:8080/a"],
    Host: ["srv.acme.dk", "", "ns.beta.dk"],
    IP: ["93.184.216.34", ""],
    Port: ["443", "", "80"],
    Notes: ["see acme.dk", "live", "", "5"],
    Contact: ["info@acme.dk", ""],
  }
  for (let i = 0; i < count; i++) {
    const separator = pick([",", ";", "\t", ", ", " | "])
    const columns = Array.from({ length: 1 + random(5) }, () => pick(Object.keys(titles)))
    const rows = Array.from({ length: 1 + random(4) }, () => columns.map((c) => pick(titles[c])).map((cell) => (random(8) ? cell : `"${cell}"`)))
    yield [...(random(8) ? [] : ["My clients"]), ...(random(5) ? [columns.join(separator)] : []), ...rows.map((row) => row.join(separator))].join("\n")
  }
}

// This hash and the one for web addresses below are what the parser gave before
// it knew types (commit 52bd310). When one changes, ordinary lines are read in
// another way.
test("sheets with no monitor types are read exactly as before", () => {
  const hash = createHash("sha256")
  let sites = 0
  for (const pasted of ordinarySheets(20_000)) {
    const list = readSiteList(pasted)
    sites += list.sites.length
    hash.update(JSON.stringify([pasted, list.sites, list.wrong, list.doubles, list.asTyped]))
  }
  assert.ok(sites > 10_000, String(sites))
  assert.equal(hash.digest("hex"), "1783f181dc9abae11c9c9c718188c9c7121cc8de6a6617f1d87681c888a7e104")
})

test("a web address stays a website, whatever word stands in front", () => {
  for (const [line, result] of [
    ["Ping: https://api.acme.dk/ping", "website https://api.acme.dk/ping (Ping)"],
    ["Ping check: https://api.acme.dk/ping", "website https://api.acme.dk/ping (Ping check)"],
    ["Ping - https://acme.dk/status?x=1", "website https://acme.dk/status?x=1 (Ping)"],
    ["Port: https://acme.dk:8443/admin", "website https://acme.dk:8443/admin (Port)"],
    ["Ping,https://ping.dk", "website https://ping.dk (Ping)"],
    ["Ping\thttps://ping.dk/a", "website https://ping.dk/a (Ping)"],
    ["Ping: acme.dk/status", "website https://acme.dk/status (Ping)"],
    ["Keyword,https://keyword.com", "website https://keyword.com (Keyword)"],
    ["Heartbeat - https://acme.dk", "website https://acme.dk (Heartbeat)"],
    ["Cron: https://acme.dk", "website https://acme.dk (Cron)"],
    ["port: 443 | 1.2.3.4 | Beta A/S", "website https://1.2.3.4 (port: 443)"],
    // With our own dot it is a row that stayed behind.
    ["Ping \u00b7 https://acme.dk", "ping ping://acme.dk (acme.dk)"],
    // A bare host goes by the word in front.
    ["Ping: s.acme.dk, Server", "ping ping://s.acme.dk (Server)"],
  ]) assert.deepEqual(show(`${line}\nlast.dk`).filter((l) => !l.includes("last.dk")), [result], line)
})

test("a type with only a space after it is asked about", () => {
  for (const line of ["Port f.acme.dk:22", "ping s.acme.dk"]) assert.deepEqual(show(line), [`not read: ${line}`])
  assert.deepEqual(show("Port Authority port.dk"), ["website https://port.dk (Port Authority)"])
})

test("a row without an address never gets its name for one", () => {
  const first = readSiteList("Type,URL/IP,Name\nPing,,Hotels.com\nPort,,")
  assert.deepEqual(first.sites, [])
  assert.deepEqual(first.wrong.map((w) => `${w.address} | ${w.reason}`), [
    "Ping \u00b7 Hotels.com \u00b7 no address | There is no web address here.", "Port \u00b7 no address | There is no web address here.",
  ])
  const again = readSiteList(first.wrong.map((w) => w.address).join("\n"))
  assert.deepEqual([again.sites, again.wrong], [[], first.wrong])
})

test("an address alone under the titles keeps its text", () => {
  const first = show("Type,URL/IP,Name\nPing,s.acme.dk,Server\nacme.dk\nhello")
  assert.deepEqual(first, ["ping ping://s.acme.dk (Server)", "not read: acme.dk", "not read: hello"])
  assert.deepEqual(show("acme.dk\nhello"), ["website https://acme.dk (acme.dk)", "not read: hello"])
})

test("the title Friendly name or URL/IP needs a type of monitor under it", () => {
  for (const title of ["URL", "URL/IP"]) {
    assert.deepEqual(show(`Type,${title},Friendly name\nShop,acme.dk,A\nBlog,beta.dk,B\nWebsite,gamma.dk,C`),
      ["website https://acme.dk (A)", "website https://beta.dk (B)", "website https://gamma.dk (C)"])
  }
  assert.deepEqual(read("Mystery,acme.dk,Shop,\nHTTP,beta.dk,Beta,"),
    ["website https://beta.dk (Beta)", "not read: Unknown type \u00b7 Shop \u00b7 acme.dk | We don't know this kind of monitor. Add it by hand."])
})

test("the port beside a WebSocket is not dropped", () => {
  const titles = "Type,Name,URL,Port"
  assert.deepEqual(read("WebSocket,Feed,wss://ws.acme.dk/a,443\nWebSocket,Two,wss://ws2.acme.dk:8443,8443", titles), ["websocket wss://ws.acme.dk/a (Feed)", "websocket wss://ws2.acme.dk:8443 (Two)"])
  for (const address of ["wss://ws.acme.dk/a", "ws.acme.dk"]) {
    assert.deepEqual(read(`WebSocket,Feed,${address},8443`, titles), [`not read: WebSocket \u00b7 Feed \u00b7 ${address} | Write the port in the address, like wss://example.com:8443.`])
  }
})

/** Lines with an address that starts with http:// or https://, and words in front that are also types. */
function* webLines(count: number) {
  let seed = 20270104
  const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max
  const pick = <T>(from: T[]): T => from[random(from.length)]
  const words = ["Ping", "Port", "Keyword", "Heartbeat", "port", "TCP", "UDP", "Cron", "Ping check", "WebSocket", "API", "DNS", "Acme", "Hotels.com", "port: 443", "5", "", "live", "info@acme.dk"]
  const addresses = ["https://acme.dk", "https://api.acme.dk/ping", "http://beta.com:8080/a?b=c", "https://zeta.pl/7,1.html", "https://93.184.216.34", "https://ping.dk/"]
  const separators = [",", ", ", ": ", " - ", "\t", ";", " | ", " ", ":"]
  const titles = ["", "", "", "Name,Website", "Client\tURL", "Website", "My sites"]
  for (let i = 0; i < count; i++) {
    const lines = Array.from({ length: 1 + random(4) }, () => {
      const cells = [...Array.from({ length: random(3) }, () => pick(words)), pick(addresses), ...Array.from({ length: random(3) }, () => pick(random(5) ? words : addresses))]
      return (random(6) ? "" : "- ") + cells.map((cell) => (random(8) ? cell : `"${cell}"`)).reduce((line, cell) => line + pick(separators) + cell)
    })
    yield [pick(titles), ...lines].filter(Boolean).join("\n")
  }
}

test("lines with a full web address are read exactly as before", () => {
  const hash = createHash("sha256")
  let sites = 0
  for (const pasted of webLines(20_000)) {
    const list = readSiteList(pasted)
    sites += list.sites.length
    hash.update(JSON.stringify([pasted, list.sites, list.wrong, list.doubles, list.asTyped]))
  }
  assert.ok(sites > 10_000, String(sites))
  assert.equal(hash.digest("hex"), "b24751c670ed7e79e4580c2e119706adf7f01bba15c7cf6d74107107f59160c5")
})
