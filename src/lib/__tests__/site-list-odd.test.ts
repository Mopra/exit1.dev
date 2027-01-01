// Run with: node --test src/lib/__tests__/site-list-odd.test.ts
// Odd pastes. Every one is read as meant, sent as typed, or shown as not read.
import test from "node:test"
import assert from "node:assert/strict"

import { isList, readSiteList } from "../site-list.ts"

/** "typed" is the quick way with the text as written. */
function read(content: string): string[] {
  const list = readSiteList(content)
  if (list.asTyped) return [`typed ${content.trim()}`]
  return [
    ...list.sites.map((site) => `${site.url} (${site.name})`),
    ...list.wrong.map((row) => `not read: ${row.address}`),
  ]
}
const check = (cases: [pasted: string, saved: string[]][]) => {
  for (const [pasted, saved] of cases) assert.deepEqual(read(pasted), saved, JSON.stringify(pasted))
}

test("a comma or semicolon after an address is never glued on", () => {
  check([
    ["https://acme.com/,Acme", ["https://acme.com/ (Acme)"]],
    ["https://acme.com/;Acme", ["https://acme.com/ (Acme)"]],
    ['"https://acme.com/","Acme"', ["https://acme.com/ (Acme)"]],
    ["name,url,interval\nAcme,https://acme.com/,5", ["https://acme.com/ (Acme)"]],
    ["name;url;interval\nAcme;https://acme.com/shop;5", ["https://acme.com/shop (Acme)"]],
    ["Acme,https://acme.com/shop,5", ["https://acme.com/shop (Acme)"]],
    ["https://acme.com/shop,\nhttps://beta.com/shop,", ["https://acme.com/shop (acme.com)", "https://beta.com/shop (beta.com)"]],
    ["https://acme.com/shop, Acme\nhttps://beta.com/shop, Beta", ["https://acme.com/shop (Acme)", "https://beta.com/shop (Beta)"]],
    ["https://acme.com,Acme\nhttps://beta.com/shop,Beta", ["https://acme.com (Acme)", "https://beta.com/shop (Beta)"]],
    ["https://acme.com/a,https://beta.com/b", ["https://acme.com/a (acme.com)", "https://beta.com/b (beta.com)"]],
    ['"Acme, Ltd","https://acme.com/a,b"', ["https://acme.com/a,b (Acme, Ltd)"]],
    ['["https://acme.com/a","https://beta.com/b"]', ["https://acme.com/a (acme.com)", "https://beta.com/b (beta.com)"]],
  ])
})

test("one address is sent exactly as typed", () => {
  for (const typed of [
    "acme.dk",
    "https://acme.dk/my page",
    "https://acme.dk/files/my report.pdf",
    "https://acme.dk/?q=red shoes",
    "https://acme.dk?q=red, blue",
    "https://acme.dk/s?q=visit beta.com",
    "https://wiadomosci.gazeta.pl/wiadomosci/7,114883,12345678.html",
    "wiadomosci.gazeta.pl/wiadomosci/7,114883,12345678.html",
    "https://acme.dk/page.",
    "https://acme.dk.",
    "https://acme.dk/page,",
    "https://user:pa,ss;word@acme.dk/login",
    "https://acme.dk/a_(b)",
    "https://acme.dk/map/@55.67,12.56,11z",
    "https://acme.dk/list?ids=1,2;3&next=beta.com,gamma.com",
    "https://web.archive.org/web/2020/https://acme.dk/",
    "https://localhost:3000",
    "localhost",
  ]) {
    assert.deepEqual(read(typed), [`typed ${typed}`])
    assert.equal(isList(readSiteList(typed)), false, typed)
  }
})

test("an unclear line is shown as not read", () => {
  check([
    ["acme.dk/shop,beta.com/shop", ["not read: acme.dk/shop,beta.com/shop"]],
    ["https://acme.dk/shop beta.com", ["not read: https://acme.dk/shop beta.com"]],
    ["Acme,https://acme.pl/7,114883,123.html", ["not read: Acme,https://acme.pl/7,114883,123.html"]],
    ["https://acme.com/shop,Acme\nbeta.com", ["https://beta.com (beta.com)", "not read: https://acme.com/shop,Acme"]],
    ["https://acme.com/my page\nbeta.com", ["https://beta.com (beta.com)", "not read: https://acme.com/my page"]],
    ["hotels.com, https://acme.dk", ["not read: hotels.com, https://acme.dk"]],
    ["https://acme.com/?ids=1,https://beta.com", ["not read: https://acme.com/?ids=1,https://beta.com"]],
    ["name,url\nAcme,https://acme.pl/7,114883,123.html", ["not read: Acme,https://acme.pl/7,114883,123.html"]],
    ["name,url,interval\nAcme,https://acme.pl/7,114.html", ["not read: Acme,https://acme.pl/7,114.html"]],
  ])
  assert.equal(isList(readSiteList("acme.dk/shop,beta.com/shop")), true)
  // A list of such addresses needs no guess, and quotes settle the rest.
  check([
    ["https://acme.pl/7,114883,1.html\nhttps://acme.pl/7,114883,2.html",
      ["https://acme.pl/7,114883,1.html (acme.pl)", "https://acme.pl/7,114883,2.html (acme.pl)"]],
    ['"acme.dk/shop,beta.com/shop"', ["https://acme.dk/shop,beta.com/shop (acme.dk)"]],
    ['"https://acme.com/my page"\nbeta.com', ["https://acme.com/my page (acme.com)", "https://beta.com (beta.com)"]],
  ])
})

test("a name that looks like a domain is a name", () => {
  check([
    ["Node.js Shop\tnodeshop.com", ["https://nodeshop.com (Node.js Shop)"]],
    ["Hotels.com,https://hotels.example.com\nAcme,https://acme.dk", ["https://hotels.example.com (Hotels.com)", "https://acme.dk (Acme)"]],
    ["Node.js, nodeshop.com", ["https://nodeshop.com (Node.js)"]],
    ["Hotels.com,https://www.hotels.com", ["https://www.hotels.com (Hotels.com)"]],
    ["https://www.hotels.com,Hotels.com", ["https://www.hotels.com (Hotels.com)"]],
    ["Hotels.com\thttps://hotels.example.com/dk", ["https://hotels.example.com/dk (Hotels.com)"]],
    ["Dr.Smith, smith.dk", ["https://smith.dk (Dr.Smith)"]],
    ["Booking.com\tbooking.dk\nAcme Ltd\tacme.dk\nBeta\tbeta.dk",
      ["https://booking.dk (Booking.com)", "https://acme.dk (Acme Ltd)", "https://beta.dk (Beta)"]],
    ["Booking.com,booking.dk\nAcme Ltd,acme.dk", ["https://booking.dk (Booking.com)", "https://acme.dk (Acme Ltd)"]],
    ["Name\tWebsite\nBooking.com\tbooking.dk", ["https://booking.dk (Booking.com)"]],
    ["Name\tWebsite\nBooking.com\t\nAcme\tacme.dk", ["https://acme.dk (Acme)", "not read: Booking.com"]],
  ])
})

test("lists keep every site", () => {
  check([
    // The field itself puts https:// before the first address that is typed.
    ["https://acme.dk, beta.com", ["https://acme.dk (acme.dk)", "https://beta.com (beta.com)"]],
    ["https://acme.dk/shop, beta.com", ["https://acme.dk/shop (acme.dk)", "https://beta.com (beta.com)"]],
    ["https://acme.dk beta.com", ["https://acme.dk (acme.dk)", "https://beta.com (beta.com)"]],
    ["https://a.dk, b.dk, https://c.dk, d.dk", ["https://a.dk (a.dk)", "https://b.dk (b.dk)", "https://c.dk (c.dk)", "https://d.dk (d.dk)"]],
    ["https://www.acme.dk,acme.dk/shop", ["https://www.acme.dk (acme.dk)", "https://acme.dk/shop (acme.dk)"]],
    ["a.dk, b.dk, c.dk\nd.dk, e.dk", ["a", "b", "c", "d", "e"].map((name) => `https://${name}.dk (${name}.dk)`)],
    ["Acme\tacme.dk\tstaging.acme.dk", ["https://acme.dk (acme.dk)", "https://staging.acme.dk (staging.acme.dk)"]],
  ])
})
