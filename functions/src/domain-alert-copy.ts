/** What a domain alert says. Pure: the notice in, words out. */
import type { DomainNotice } from "./domain-expiry-policy";
import type { WebhookEvent } from "./types";

export interface DomainAlertCopy {
  event: WebhookEvent;
  emoji: string;
  /** Short state for a headline: "Domain EXPIRED: example.com". */
  label: string;
  subject: string;
  /** What it means and what to do. Empty when the headline and the date say it all. */
  message: string;
  /** Undefined: this one is not worth a text message. */
  sms?: string;
}

/** "5 days", "1 day", "less than a day". */
export const daysLeftText = (days: number): string =>
  days < 1 ? "less than a day" : days === 1 ? "1 day" : `${days} days`;

export function domainAlertCopy(notice: DomainNotice, domain: string): DomainAlertCopy {
  switch (notice.kind) {
    case "expiring": {
      const left = daysLeftText(notice.daysUntilExpiry);
      return {
        event: "domain_expiring",
        emoji: "⏰",
        label: "EXPIRING SOON",
        subject: `Domain Expiring Soon: ${domain} (${left})`,
        message: "Renew your domain before it expires to avoid service disruption.",
        sms: `Domain ${domain} expires in ${left}. Renew soon.`,
      };
    }
    case "expired":
      return {
        event: "domain_expired",
        emoji: "🚨",
        label: "EXPIRED",
        subject: `DOMAIN EXPIRED: ${domain}`,
        message: "The expiry date has passed. Renew the domain at your registrar right away to avoid losing it. If it renews by itself there, check that the payment went through.",
        sms: `DOMAIN EXPIRED: ${domain}. Renew it at your registrar right away.`,
      };
    case "registry_extended":
      return {
        event: "domain_expiring",
        emoji: "⏰",
        label: "RENEWAL NOT CONFIRMED",
        subject: `Check your domain renewal: ${domain}`,
        message: "The registry extended the expiry date by itself. That does not show that the renewal is paid. Check with your registrar that it was paid, or you can still lose the domain.",
      };
    case "redemption":
      return {
        event: "domain_expired",
        emoji: "🚨",
        label: "IN REDEMPTION",
        subject: `DOMAIN IN REDEMPTION: ${domain}`,
        message: "The domain was not renewed and has been deleted at the registry. You can still get it back for a short time, usually for an extra fee. Contact your registrar today.",
        sms: `DOMAIN IN REDEMPTION: ${domain}. You can still get it back for a short time. Contact your registrar today.`,
      };
    case "pending_delete":
      return {
        event: "domain_expired",
        emoji: "🚨",
        label: "ABOUT TO BE DELETED",
        subject: `DOMAIN ABOUT TO BE DELETED: ${domain}`,
        message: "The registry is about to release this domain, and then anybody can register it. Contact your registrar right away to hear what is still possible.",
        sms: `DOMAIN ABOUT TO BE DELETED: ${domain}. Contact your registrar right away.`,
      };
    case "renewed":
      return {
        event: "domain_renewed",
        emoji: "🎉",
        label: "RENEWED",
        subject: `Domain Renewed: ${domain}`,
        message: "The registry shows a new expiry date. Your expiry warnings start over for the new period.",
      };
  }
}
