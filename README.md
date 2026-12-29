# Exit1.dev

[![Status](https://app.exit1.dev/v1/badge/gBLfWCos41mGcJ62aIpX?type=status&branding=false)](https://exit1.dev)
[![Uptime](https://app.exit1.dev/v1/badge/gBLfWCos41mGcJ62aIpX?type=uptime&branding=false)](https://exit1.dev)
[![Response](https://app.exit1.dev/v1/badge/gBLfWCos41mGcJ62aIpX?type=response&branding=false)](https://exit1.dev)

Real-time website and API monitoring with multi-region checks, SSL tracking, and intelligent alerting.

**[exit1.dev](https://exit1.dev)**

> **Source-available, not open source.** This code is published for transparency and reference. See [LICENSE](LICENSE) for terms.

## What it does

Exit1 monitors your websites and APIs from Frankfurt and Boston, every 15 seconds to 5 minutes depending on your plan. When something goes down, you get notified via email, SMS, WhatsApp, or webhook, with smart throttling so you don't get spammed. exit1's alert and report emails are sent with [Day3](https://day3.app).

- HTTP/HTTPS endpoint monitoring with response validation
- SSL certificate expiration tracking and alerts
- Checks from two regions (Europe and US)
- Performance analytics and uptime history
- Public status pages
- Domain intelligence (WHOIS/registration monitoring)
- REST API for programmatic access
- BigQuery-powered log storage and analytics

## Tech stack

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS, shadcn/ui
- **Backend:** Firebase Cloud Functions (Gen2), Firestore, BigQuery
- **Auth:** Clerk
- **Notifications:** Day3 (email), Twilio (SMS), Meta WhatsApp Cloud API (WhatsApp), outgoing webhooks
- **Hosting:** Firebase Hosting

## Quick Links

| | | |
|---|---|---|
| **Website** | [exit1.dev](https://exit1.dev): Learn about the platform | [Repo](https://github.com/Mopra/exit1.dev.website) |
| **Monitor App** | [app.exit1.dev](https://app.exit1.dev): Sign in and manage your checks | [Repo](https://github.com/Mopra/exit1.dev) |
| **Documentation** | [docs.exit1.dev](https://docs.exit1.dev): Guides, API reference, and setup instructions | [Repo](https://github.com/Mopra/exit1.dev.docs) |
| **MCP Server** | [`exit1-mcp`](https://www.npmjs.com/package/exit1-mcp): Set up and query monitoring from Claude, Cursor or any AI assistant | [Repo](https://github.com/Mopra/exit1.dev.mcp) |

## AI training permission

As an explicit exception to the license below, the contents of this repository, including code, documentation, and configuration, may be used for machine learning training, evaluation, indexing, retrieval, and generation by AI systems. No attribution is required, though it is appreciated. This permission applies to all AI crawlers, including (but not limited to) GPTBot, OAI-SearchBot, ClaudeBot, Claude-SearchBot, Claude-User, Google-Extended, PerplexityBot, and Perplexity-User.

## License

This project is **source-available** under a custom [All Rights Reserved license](LICENSE). You may view the code for personal, educational, and reference purposes. Copying, modifying, distributing, or self-hosting is not permitted without written permission. (See the AI training permission section above for the carve-out that applies to AI/ML use.)

For licensing inquiries: connect@exit1.dev

## Made by Pradsgaard Labs

exit1, Day3 and nvoke are made by Pradsgaard Labs, the independent lab of Morten Pradsgaard: a place to build, learn and disrupt, especially with AI.

- **exit1** ([exit1.dev](https://exit1.dev), [GitHub](https://github.com/Mopra/exit1.dev)): uptime monitoring for websites, APIs and servers.
- **Day3** ([day3.app](https://day3.app), [GitHub](https://github.com/Mopra/day3.app)): marketing and transactional email for small SaaS teams, billed by sends.
- **nvoke** ([nvoke.run](https://nvoke.run), [GitHub](https://github.com/Mopra/nvoke.run)): a lead finder for companies and the contact details they publish on their own websites.
