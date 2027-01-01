// Run with: node --test src/lib/__tests__/site-list-types.test.ts
// A sheet from UptimeRobot with a type column. A ping or port row that turns
// into a website check reports a healthy server as down.
import test from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"

import { isList, readSiteList, retryLine } from "../site-list.ts"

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
    ["Port,db.acme.dk,Database,", "not read: Port \u00b7 db.acme.dk | Add the port, like db.example.com:5432."],
    ["Port,db.acme.dk,Database,abc", "not read: Port \u00b7 db.acme.dk | Add the port, like db.example.com:5432."],
    ["Port,db.acme.dk:5432,Database,3306", "not read: Port \u00b7 db.acme.dk | It has two ports, 5432 and 3306. Write the right one."],
    ["Ping,server,Server,", "not read: Ping \u00b7 server | This name can't be found from the internet. Use the full host name."],
    ["Keyword,https://acme.dk,Shop,", `not read: Keyword \u00b7 https://acme.dk | ${KEYWORD}`],
    ["API,https://acme.dk/v1,Api,", "not read: API \u00b7 https://acme.dk/v1 | Rules for the JSON answer do not come along. Add this one by hand."],
    ["Heartbeat,https://heartbeat.uptimerobot.com/m1,Nightly job,", "not read: Heartbeat \u00b7 https://heartbeat.uptimerobot.com/m1 | A heartbeat needs a new ping address in your job. Add it with Add Check."],
    ["Heartbeat,,Nightly job,", "not read: Heartbeat \u00b7 Nightly job | A heartbeat needs a new ping address in your job. Add it with Add Check."],
    ["DNS,acme.dk,Names,", "not read: DNS \u00b7 acme.dk | DNS checks can't be imported yet. Add it with Add Check."],
    ["Mystery,acme.dk,Shop,", "not read: Unknown type \u00b7 acme.dk | We don't know this kind of monitor. Add it by hand."],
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
    ["ping ping://a.acme.dk (Server)", `not read: Keyword \u00b7 acme.dk | ${KEYWORD}`])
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
    const pasted = [["Type", "URL/IP", "Friendly Name", "Port"], ...rows.map((r) => [r.type, r.scheme + r.host + r.tail, r.name, r.port])].map((cells) => cells.join(separator)).join("\n")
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
