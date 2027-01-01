/**
 * Real WHOIS answers, fetched from the registries on 2027-01-01. Labels, order,
 * spacing and dates are as sent. The domain, the registrant, the contacts and
 * every address, phone number and id are replaced: nobody here is real.
 */

function skAnswer(domain: string, created: string, validUntil: string, updated: string): string {
  return `
Domain:                       ${domain}
Created:                      ${created}
Valid Until:                  ${validUntil}
Updated:                      ${updated}
Domain Status:                clientTransferProhibited, clientDeleteProhibited
Nameserver:                   ns1.example.com
Nameserver:                   ns2.example.com
DNSSEC:                       Yes

Domain registrant:            EXAMPLE-REGISTRANT
Name:                         Example Registrant
Organization:                 Example Registrant
Organization ID:              00000000
Street:                       Example Street 1
City:                         Bratislava
Postal Code:                  00000
Country Code:                 SK
Authorised Registrar:         EXAM-0001
Created:                      2026-03-09
Updated:                      2026-07-02

Registrar:                    EXAM-0001
Name:                         Example Registrar
Organization:                 Example Registrar
Organization ID:              00000000
Phone:                        +421.000000000
Email:                        registrar@example.com
Street:                       Example Street 2
City:                         Bratislava
Postal Code:                  00000
Country Code:                 SK
Created:                      2017-09-01
Updated:                      2026-12-31
`;
}

/** .sk, whois.sk-nic.sk */
export const SK_ANSWERS = [
  skAnswer("example-one.sk", "2026-01-31", "2028-01-31", "2026-03-09"),
  skAnswer("example-two.sk", "2020-07-13", "2027-07-13", "2026-02-26"),
];

/** .cn (here .com.cn), whois.cnnic.cn */
export const CN_ANSWER = `Domain Name: example.com.cn
ROID: 00000000s00000s00000000-cn
Domain Status: ok
Registrant: Example Registrant
Registrant Contact Email: registrant@example.com
Sponsoring Registrar: Example Registrar
Name Server: ns2.example.com
Name Server: ns1.example.com
Registration Time: 2014-09-10 04:09:21
Expiration Time: 2027-09-10 04:09:21
DNSSEC: unsigned
`;

/** .de, whois.denic.de: no expiry date at all. The legal text on top is left out. */
export const DE_ANSWER = `
Domain: example.de
Nserver: ns1.example.com
Nserver: ns2.example.com
Status: connect
Changed: 2026-12-17T21:36:33+01:00
`;

/** .eu, whois.eu: no dates at all. The legal text on top is left out. */
export const EU_ANSWER = `% WHOIS example.eu
Domain: example.eu
Script: LATIN

Registrant:
        NOT DISCLOSED!
        Visit www.eurid.eu for the web-based WHOIS.

Technical:
        Organisation: Example Registrar
        Language: fr
        Email: tech@example.com

Registrar:
        Name: EXAMPLE
        Website: https://www.example.com

Name servers:
        ns1.example.com
        ns2.example.com

Please visit www.eurid.eu for more info.
`;
