// Run with: node --test src/lib/__tests__/site-list-odd.test.ts
// Odd pastes. An address is saved as written, or the line is shown as not read.
import test from "node:test"
import assert from "node:assert/strict"

import { fieldValue, isList, readSiteList, retryLine } from "../site-list.ts"

/** "typed" is the quick way with the text as written. */
function read(content: string): string[] {
  const list = readSiteList(content)
  if (!isList(list)) return ["typed"]
  return [
    ...list.sites.map((site) => `${site.url} (${site.name})`),
    ...list.wrong.map((row) => `not read: ${row.address}`),
  ]
}
const check = (cases: [pasted: string, saved: string[]][]) => {
  for (const [pasted, saved] of cases) assert.deepEqual(read(pasted), saved, JSON.stringify(pasted))
}
/** In a list, where nothing goes the quick way. */
const inList = (lines: string[]) => check(lines.map((line) => [`${line}\nlast.dk`, ["https://last.dk (last.dk)", `not read: ${line}`]]))

test("the quick way: one line that is the address", () => {
  for (const typed of [
    "", "acme.dk", " https://acme.dk \n", "acme.dk/shop", "localhost:3000", "info@acme.dk",
    "https://acme.dk/my page",
    "https://acme.dk/?q=red shoes",
    "https://acme.dk?q=red, blue",
    "https://wiadomosci.gazeta.pl/wiadomosci/7,114883,12345678.html",
    "acme.pl/7,114883,12345678.html",
    "https://acme.dk/page.",
    "https://user:pa,ss;word@acme.dk/login",
    "https://acme.dk/map/@55.67,12.56,11z",
    "https://acme.dk/list?ids=1,2;3&next=beta.com,gamma.com",
    "https://web.archive.org/web/2020/https://acme.dk/",
    "https://acme.com/shop,Acme", "https://acme.com/shop|Acme", "https://acme.com/a1,5",
  ]) assert.deepEqual(read(typed), ["typed"], typed)
})

test("everything else is shown first, also one site", () => {
  check([
    ["Acme\tinfo@acme.com", ["not read: Acme\tinfo@acme.com"]],
    ["Website\nshop.acme.internal", ["not read: shop.acme.internal"]],
    ["Acme - https://acme.com/shop - live", ["not read: Acme - https://acme.com/shop - live"]],
    ["Acme https://acme.com/shop", ["https://acme.com/shop (Acme)"]],
    ["Acme: https://acme.com/shop, 5", ["https://acme.com/shop (Acme)"]],
    ["Acme, https://acme.com/map/a,b", ["not read: Acme, https://acme.com/map/a,b"]],
    ["Acme,https://acme.com/shop,5", ["not read: Acme,https://acme.com/shop,5"]],
    ["Hotels.com - https://www.hotels.com/a", ["https://www.hotels.com/a (Hotels.com)"]],
    ["Name\tWebsite\nacme.com\t", ["not read: acme.com"]],
    ["acme.com\thttps://beta.com", ["https://beta.com (beta.com)", "not read: acme.com"]],
    ["https://acme.dk beta.com", ["https://acme.dk (acme.dk)", "not read: beta.com"]],
    ["https://acme.dk/shop beta.com", ["not read: https://acme.dk/shop beta.com"]],
    ["https://a.dk/x,https://b.dk/y", ["https://a.dk/x (a.dk)", "https://b.dk/y (b.dk)"]],
    ["acme.dk/shop,beta.com/shop", ["not read: acme.dk/shop,beta.com/shop"]],
    ["acme.dk,beta.com", ["https://acme.dk (acme.dk)", "https://beta.com (beta.com)"]],
    ["hello there", ["not read: hello there"]],
    ["[Acme](https://acme.dk)", ["not read: [Acme](https://acme.dk)"]],
  ])
})

test("a separator inside a path is never cut and never glued on", () => {
  inList([
    "https://acme.com/shop|Acme", "https://acme.com/a1,5", "https://acme.com/shop,Acme", "https://acme.com/,Acme",
    "https://acme.com/;Acme", "https://acme.pl/7,114883,1.html", "Acme|https://acme.com/a;b", '"Acme",https://acme.com/a,b',
    "Dr.Smith,www.beta.com: Hotels.com", "See https://acme.com/shop.", "Acme (see https://acme.com/shop)", "acme.com/shop: Acme",
    "https://acme.com/my page", "acme.com/my page", "https://user:pa,ss@acme.com", "Acme\thttps://acme.com/a,b",
    "Acme\thttps://acme.com/a b", '"https://acme.com/a, beta.com"',
  ])
})

test("quotes and a title row say where an address ends", () => {
  check([
    ['"https://acme.com/","Acme"', ["https://acme.com/ (Acme)"]],
    ['"Acme, Ltd";"https://acme.com/a,b"', ["https://acme.com/a,b (Acme, Ltd)"]],
    ['"https://acme.com/my page"', ["https://acme.com/my page (acme.com)"]],
    ["name,url,interval\nAcme,https://acme.com/,5", ["https://acme.com/ (Acme)"]],
    ["Client;Website\nAcme;https://acme.com/shop", ["https://acme.com/shop (Acme)"]],
    ["name,url\nAcme,https://acme.pl/7,1.html", ["not read: Acme,https://acme.pl/7,1.html"]],
    ["Name\tWebsite\nHotels.com\thotels.dk", ["https://hotels.dk (Hotels.com)"]],
    ["Name\tWebsite\tOld site\nAcme\tacme.dk\told.dk", ["https://acme.dk (Acme)", "not read: old.dk"]],
  ])
})

test("a name that looks like a domain is never saved as a site", () => {
  check([
    ["Node.js Shop\tnodeshop.com", ["https://nodeshop.com (Node.js Shop)"]],
    ["Dr.Smith, smith.dk", ["https://smith.dk (Dr.Smith)"]],
    ["Hotels.com,https://www.hotels.com", ["https://www.hotels.com (Hotels.com)"]],
    ["https://www.acme.dk,acme.dk/shop", ["https://www.acme.dk (acme.dk)", "not read: acme.dk/shop"]],
    ["Hotels.com Group\thttps://hotels.dk", ["https://hotels.dk (Hotels.com Group)"]],
    ["Hotels.com, hotels.dk", ["not read: Hotels.com, hotels.dk"]],
  ])
})

test("https:// that the field added is taken off again when a list is typed", () => {
  assert.deepEqual(fieldValue("a", false), { value: "https://a", added: true })
  assert.deepEqual(fieldValue("https://acme.dk", true), { value: "https://acme.dk", added: true })
  assert.deepEqual(fieldValue("https://acme.dk,", true), { value: "acme.dk,", added: false })
  assert.deepEqual(fieldValue("https://acme.dk/my page", false), { value: "https://acme.dk/my page", added: false })
  assert.deepEqual(fieldValue("acme.dk, beta.com", false), { value: "acme.dk, beta.com", added: false })
  assert.deepEqual(fieldValue("", true), { value: "", added: false })
})

test("a site that failed can be read again", () => {
  for (const site of [
    { url: "https://acme.dk", name: "acme.dk" }, { url: "https://acme.dk/a,b", name: "Acme, \"Ltd\"" },
    { url: "https://acme.dk/my page", name: "acme.dk" }, { url: "https://acme.dk/x", name: "Acme Ltd" },
  ]) assert.deepEqual(readSiteList(`${retryLine(site)}\nlast.dk`).sites[0], { ...site, type: "website" })
})

// The property that matters: whatever is pasted, an address that is saved is one
// that was there, character for character.
test("random lines never save an address that was not there", () => {
  let seed = 20270101
  const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max
  const pick = <T>(from: T[]): T => from[random(from.length)]
  const addresses = [
    "acme.dk", "www.beta.com", "gamma.co.uk/shop", "delta.dk/a?b=c", "https://acme.com", "https://beta.com/", "https://gamma.com/shop",
    "http://delta.com:8080/a/b", "https://eps.com/map/a,b", "https://zeta.pl/7,114883,12345678.html", "https://eta.com/?ids=1,2;3",
    "https://theta.com/a|b", "https://iota.com/a;b=1", "https://kappa.com/page.", "https://user:pa,ss@lambda.com/x", "93.184.216.34", "https://a1.com/a1",
  ]
  const names = ["Acme", "Acme Ltd", "Node.js", "Node.js Shop", "Dr.Smith", "Hotels.com", "A/S Beta", "5", "12.5", "v2.0", "live", "-", "info@acme.dk", "", "b.html", "Smith & Co."]
  const separators = [",", ", ", ";", "; ", "\t", " ", " | ", "|", " - ", ": ", ",,", " , "]
  const known = new Set(addresses.map((address) => (address.includes("://") ? address : `https://${address}`)))
  const titles = ["", "", "", "Name\tWebsite", "Website", "name,url"]

  let saved = 0
  for (let i = 0; i < 30_000; i++) {
    const lines = Array.from({ length: 1 + random(3) }, () => {
      let line = ""
      const cells = 1 + random(4)
      for (let c = 0; c < cells; c++) {
        const cell = random(2) ? pick(addresses) : pick(names)
        line += (c ? pick(separators) : "") + (random(6) ? cell : `"${cell}"`)
      }
      return line
    })
    const pasted = [pick(titles), ...lines].filter(Boolean).join("\n")
    const list = readSiteList(pasted)
    if (!isList(list)) {
      assert.ok(!/[\t\n]/.test(pasted.trim()) && (/^https?:\/\//.test(pasted.trim()) || !/\s/.test(pasted.trim())), pasted)
      continue
    }
    for (const { url } of list.sites) {
      saved++
      // With no address beside it, or in the column for sites, "Hotels.com" is a site.
      const standsAlone = url === "https://Hotels.com" && (/^name/i.test(pasted) || lines.some((line) => line.includes("Hotels.com") && !addresses.some((address) => line.replace(/info@acme\.dk/g, "").includes(address))))
      assert.ok(known.has(url) || standsAlone, `${JSON.stringify(pasted)} saved ${url}`)
    }
    // Nothing that is clearly an address goes missing: it is saved, a double, or shown.
    const shown = [...list.sites.map((s) => `${s.url} ${s.name}`), ...list.wrong.map((w) => w.address)].join("\n")
    for (const [address] of pasted.matchAll(/https?:\/\/[a-z0-9.]+\.(?:com|pl)/g)) assert.ok(shown.includes(address), `${JSON.stringify(pasted)} lost ${address}`)
  }
  assert.ok(saved > 10_000, String(saved))
})
