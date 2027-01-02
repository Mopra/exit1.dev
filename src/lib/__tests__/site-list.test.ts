// Run with: node --test src/lib/__tests__/site-list.test.ts
import test from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"

import { addingLine, importLimitNotes, isList, limitNotes, listSummary, readSiteList, roomFor } from "../site-list.ts"

// The server's own rules, not a copy. functions/src writes its imports without
// an extension, which plain node needs.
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

const urls = (content: string) => readSiteList(content).sites.map((site) => site.url)
const names = (content: string) => readSiteList(content).sites.map((site) => site.name)
const wrong = (content: string) => readSiteList(content).wrong.map((row) => row.address)

const THREE = ["https://acme.dk", "https://beta.com", "https://gamma.co.uk"]

test("the same three sites, however they are separated", () => {
  for (const pasted of [
    "acme.dk\nbeta.com\ngamma.co.uk",
    "acme.dk\r\nbeta.com\r\n\r\ngamma.co.uk\r\n",
    "acme.dk, beta.com, gamma.co.uk",
    "acme.dk,beta.com,gamma.co.uk",
    "acme.dk; beta.com;gamma.co.uk",
    "acme.dk beta.com   gamma.co.uk",
    "acme.dk\tbeta.com\tgamma.co.uk",
    "- acme.dk\n* beta.com\n3. gamma.co.uk",
    '"acme.dk"\n"beta.com"\n<gamma.co.uk>',
    "Website\nacme.dk\nbeta.com\ngamma.co.uk",
    "acme.dk, beta.com, gamma.co.uk.",
    "acme.dk|beta.com | gamma.co.uk",
  ]) {
    const list = readSiteList(pasted)
    assert.deepEqual(list.sites.map((site) => site.url), THREE, pasted)
    assert.deepEqual(list.wrong, [], pasted)
    assert.equal(isList(list), true)
  }
})

test("addresses are kept as written, and in quotes commas stay there", () => {
  for (const address of [
    "https://acme.dk/map/@55.67,12.56,11z",
    "https://acme.dk/list?ids=1,2;3&next=beta.com,gamma.com",
    "http://acme.dk:8080/a_(b)",
    "https://user:secret@acme.dk/login",
    "https://m\u00fcnchen.de",
    "http://93.184.216.34/status",
  ]) assert.deepEqual(urls(`"${address}"`), [address])
  assert.deepEqual(urls("acme.dk/shop, beta.com/shop"), ["https://acme.dk/shop", "https://beta.com/shop"])
})

test("a list with nothing usable is still shown as a list", () => {
  const list = readSiteList("beta\ngamma")
  assert.equal(isList(list), true)
  assert.equal(listSummary(list), "0 sites found, 2 look wrong")
})

test("doubles are removed by the server's rule", () => {
  const list = readSiteList("acme.dk\nhttps://ACME.dk/\nhttps://acme.dk:443\nacme.dk/shop\nacme.dk/shop/\nhttp://acme.dk\nwww.acme.dk")
  assert.deepEqual(list.sites.map((site) => site.url), ["https://acme.dk", "https://acme.dk/shop", "http://acme.dk", "https://www.acme.dk"])
  assert.equal(list.doubles, 3)
})

test("rows from a sheet: the name beside the address is used, a contact is left alone", () => {
  const sheet = "Client\tWebsite\tContact\tStatus\nAcme Ltd\tacme.dk\tinfo@acme.dk\tlive\n2\twww.beta.com\t\t"
  assert.deepEqual(urls(sheet), ["https://acme.dk", "https://www.beta.com"])
  assert.deepEqual(names(sheet), ["Acme Ltd", "beta.com"])
  assert.deepEqual(wrong(sheet), [])
  assert.deepEqual(names('"Acme Ltd",https://acme.dk\nbeta.com, Beta shop\nGamma: gamma.co.uk'), ["Acme Ltd", "Beta shop", "Gamma"])
  assert.deepEqual(names(`acme.dk\t${"x".repeat(201)}`), ["acme.dk"])
  assert.deepEqual(wrong("Acme\tacme.dk\tstaging.acme.dk"), [])
})

test("what is no address is shown, never dropped in silence", () => {
  assert.deepEqual(wrong("acme.dk\nbeta\ngamma,com\ninfo@delta.dk\nwww.epsilon\nftp://zeta.dk\nhttps://\n-----\n12.34.56"),
    ["beta", "gamma,com", "info@delta.dk", "www.epsilon", "ftp://zeta.dk", "https://", "12.34.56"])
  assert.deepEqual(wrong("acme.dk, beta, gamma.co.uk"), ["beta"])
  // A title is only a title on the first row.
  assert.deepEqual(wrong("acme.dk\nwebsite"), ["website"])
})

test("every site found passes the server's rules", () => {
  const { sites } = readSiteList("acme.dk\nAcme, www.beta.com/a?b=c\nhttp://gamma.co.uk:8080\nm\u00fcnchen.de, 93.184.216.34")
  assert.equal(sites.length, 5)
  for (const site of sites) assert.deepEqual(CONFIG.validateUrl(site.url, site.type), { valid: true }, site.url)
})

test("the summary", () => {
  assert.equal(listSummary(readSiteList("acme.dk\nbeta.com")), "2 sites found")
  assert.equal(listSummary(readSiteList("acme.dk\nbeta\nacme.dk")), "1 site found, 1 looks wrong, 1 double removed")
  assert.equal(listSummary(readSiteList("a.dk\nb.dk\nc\nd\na.dk\na.dk")), "2 sites found, 2 look wrong, 2 doubles removed")
})

test("a very long paste is read quickly", () => {
  const started = performance.now()
  assert.equal(readSiteList(Array.from({ length: 20_000 }, (_, i) => `site${i}.com`).join("\n")).sites.length, 20_000)
  readSiteList("a".repeat(200_000))
  readSiteList("a.".repeat(50_000))
  readSiteList("a,".repeat(50_000))
  assert.ok(performance.now() - started < 3000)
})

test("the limit is told in numbers, and only when it matters", () => {
  const room = (maxChecks: number, added = 0) => ({ maxChecks, maxPerDay: 500, added })
  assert.deepEqual(limitNotes(12, room(50), null), [])
  assert.deepEqual(limitNotes(50, room(250), { keeps: 50 }), [])
  assert.deepEqual(limitNotes(51, room(50), null), ["Your plan holds 50 sites. There is room for the first 50, so 1 is left out."])
  assert.deepEqual(limitNotes(3, room(50, 50), null), ["Your plan holds 50 sites. There is no room for more."])
  assert.deepEqual(limitNotes(60, room(250), { keeps: 50 }), [
    "When your free week ends, the Free plan keeps 50 sites running and pauses the rest.",
  ])
  assert.deepEqual(limitNotes(300, room(250), { keeps: 50 }), [
    "Your free week holds 250 sites. There is room for the first 250, so 50 are left out.",
    "When your free week ends, the Free plan keeps 50 sites running and pauses the rest.",
  ])
  assert.deepEqual(limitNotes(700, room(1000), null), [
    "You can add 500 sites a day. There is room for the first 500, so 200 are left out.",
  ])
  assert.equal(roomFor(room(50, 60)), 0)
})

test("an import in the free week tells what is paused after it, counting the checks that are there", () => {
  const week = (existing: number) => ({ maxChecks: 250, existing, inFreeWeek: true })
  const paused = "When your free week ends, the Free plan keeps 50 sites running and pauses the rest."
  assert.deepEqual(importLimitNotes(100, week(0)), [paused])
  assert.deepEqual(importLimitNotes(10, week(45)), [paused])
  assert.deepEqual(importLimitNotes(10, week(40)), [])
  assert.deepEqual(importLimitNotes(100, week(200)), [
    "Your free week holds 250 sites. There is room for the first 50, so 50 are left out.",
    paused,
  ])
  assert.deepEqual(importLimitNotes(0, week(60)), [])
  assert.deepEqual(importLimitNotes(600, { maxChecks: 1000, existing: 300, inFreeWeek: false }), [])
})

test("a screen reader hears the start and each quarter, not every batch", () => {
  const heard = [...new Set([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((done) => addingLine(done, 100)))]
  assert.deepEqual(heard, ["Adding 100 sites.", "25 of 100 sites done.", "50 of 100 sites done.", "75 of 100 sites done."])
  assert.equal(addingLine(10, 12), "Adding 12 sites.")
})
