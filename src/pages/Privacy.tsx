import { PageContainer, PublicPageHeader } from '@/components/layout';
import { Shield, ArrowLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import Footer from '@/components/layout/Footer';

export default function Privacy() {
  const navigate = useNavigate();

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <PublicPageHeader />
      <div className="flex-1 overflow-y-auto overflow-x-hidden">
        <PageContainer className="overflow-visible">
          <div className="max-w-3xl mx-auto px-3 sm:px-4 py-6 sm:py-12 space-y-6 sm:space-y-10">
            <button
              onClick={() => navigate(-1)}
              className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </button>
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <Shield className="h-6 w-6 text-muted-foreground" />
                <h1 className="text-2xl sm:text-3xl font-bold">Privacy Policy</h1>
              </div>
              <p className="text-sm text-muted-foreground">Last updated: January 2, 2027</p>
            </div>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">1. Introduction</h2>
              <p className="text-muted-foreground leading-relaxed">
                Exit1.dev ("we", "us", or "our") operates the website monitoring service at exit1.dev.
                This Privacy Policy describes how we collect, use, and protect your personal information
                when you use our service.
              </p>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">2. Information We Collect</h2>
              <p className="text-muted-foreground leading-relaxed">
                We collect the following types of information:
              </p>
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground">
                <li><strong className="text-foreground">Account information:</strong> Your name, email address, and sign-in details when you create an account.</li>
                <li><strong className="text-foreground">Alert contacts:</strong> The email addresses, phone numbers (SMS and WhatsApp), Telegram chats, Pushover keys, and webhook addresses you add, and the addresses of teammates and report recipients you enter.</li>
                <li><strong className="text-foreground">Monitors:</strong> The addresses you monitor and their settings, including any custom headers and request bodies you add.</li>
                <li><strong className="text-foreground">Check results:</strong> Response times, status codes, error messages, SSL certificate information, and details about the server that answered. If a content rule fails, we also keep a short sample of the response.</li>
                <li><strong className="text-foreground">How you found and use us:</strong> The page or campaign that first brought you here, your answers to the questions at sign-up, and how you use the app.</li>
                <li><strong className="text-foreground">Visitors of public pages:</strong> If you put our status badge on your site, we log the IP address, browser, and referring page of those who load it. If someone follows a service on exit1.dev/status by email, we keep that address until they unfollow.</li>
                <li><strong className="text-foreground">Billing information:</strong> Payments and company details are handled by our billing provider. Card numbers are not stored on our servers.</li>
              </ul>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">3. How We Use Your Information</h2>
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground">
                <li>To provide and maintain our website monitoring service.</li>
                <li>To send you alerts via email, SMS, WhatsApp, Telegram, Pushover, or webhooks when your monitored websites experience issues.</li>
                <li>To process your payments and manage your subscription.</li>
                <li>To communicate with you about service updates, security alerts, and support.</li>
                <li>To improve our service and develop new features.</li>
              </ul>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">4. SMS Text Messaging</h2>
              <p className="text-muted-foreground leading-relaxed">
                If you opt in to SMS alerts by providing your phone number on our SMS Settings page,
                we will send you text messages related to your website monitoring alerts. Specifically:
              </p>
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground">
                <li><strong className="text-foreground">Types of messages:</strong> Website down/up notifications, SSL certificate errors and warnings, and domain expiry alerts.</li>
                <li><strong className="text-foreground">Message frequency:</strong> Varies based on your alert configuration and the status of your monitored websites. Messages are subject to hourly and monthly limits.</li>
                <li><strong className="text-foreground">Opt-in:</strong> SMS alerts are opt-in only. You must explicitly add your phone number and enable SMS notifications in your account settings.</li>
                <li><strong className="text-foreground">Opt-out:</strong> You can opt out at any time by replying STOP to any message, removing your phone number from settings, or disabling SMS alerts in your account.</li>
                <li><strong className="text-foreground">Help:</strong> Reply HELP to any message for assistance, or contact us at connect@exit1.dev.</li>
                <li><strong className="text-foreground">Costs:</strong> Message and data rates may apply. Check with your carrier for details.</li>
                <li><strong className="text-foreground">No sharing:</strong> No mobile information will be shared with third parties or affiliates for marketing or promotional purposes. Your phone number is only used to deliver the alerts you have configured.</li>
              </ul>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">5. Product and Marketing Emails</h2>
              <p className="text-muted-foreground leading-relaxed">
                In addition to transactional emails (account, billing, security, and monitoring alerts), we
                sometimes email you about our own service: new features, trials, and plan offers. We do this
                on the basis of our legitimate interest in telling customers about the service they use.
              </p>
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground">
                <li><strong className="text-foreground">Scope:</strong> We only email you about exit1.dev itself. We do not send third-party advertising and we do not share your email with third parties for their marketing.</li>
                <li><strong className="text-foreground">Frequency:</strong> New users get a few emails in their first weeks. After that, mostly when we ship something or change a plan.</li>
                <li><strong className="text-foreground">Opt-out:</strong> Reply "stop" to the email or write to connect@exit1.dev, and we stop sending these messages, free of charge. You still get emails about your account itself, such as alerts, billing, and changes to your plan.</li>
                <li><strong className="text-foreground">Email provider:</strong> We send email through Day3, with Resend as backup. Both hold your name and email address.</li>
              </ul>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">6. Who Processes Your Data</h2>
              <p className="text-muted-foreground leading-relaxed">
                We do not sell your personal information. These companies process data for us:
              </p>
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground">
                <li><strong className="text-foreground">Google (Firebase and Google Cloud):</strong> Runs the app and our databases. Google Analytics is described in section 10.</li>
                <li><strong className="text-foreground">Clerk, with Stripe:</strong> Sign-in, billing, payments, and receipts.</li>
                <li><strong className="text-foreground">Hostinger:</strong> The servers in Frankfurt and Boston that run the checks and send the alerts.</li>
                <li><strong className="text-foreground">Day3 and Resend:</strong> Sending email and keeping the contact list.</li>
                <li><strong className="text-foreground">Twilio and Meta:</strong> Twilio delivers SMS alerts and Meta delivers WhatsApp alerts, if you turn them on.</li>
                <li><strong className="text-foreground">Microsoft Clarity:</strong> Shows us how the app is used. See section 10.</li>
                <li><strong className="text-foreground">Cloudflare:</strong> Serves status pages on your own domain, if you use one.</li>
                <li><strong className="text-foreground">ipwho.is:</strong> Looks up the location of a monitored server from its IP address.</li>
              </ul>
              <p className="text-muted-foreground leading-relaxed">
                Services you connect yourself, such as Slack, Discord, Microsoft Teams, Telegram, Pushover, or
                PagerDuty, receive the alerts you send them. We also share data when the law, a court order,
                or an authority requires it.
              </p>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">7. Data Storage and Security</h2>
              <p className="text-muted-foreground leading-relaxed">
                Your account, monitor settings, alert contacts, and status pages are stored in Europe (Google
                Firestore). Check history, uptime totals, sign-up answers, and badge views are stored in the
                United States (Google BigQuery).
              </p>
              <p className="text-muted-foreground leading-relaxed">
                Our website, app, and API use encrypted connections (TLS), and Google encrypts the stored data.
              </p>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">8. Data Retention and Deletion</h2>
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground">
                <li><strong className="text-foreground">Account data:</strong> Kept for as long as you have an account.</li>
                <li><strong className="text-foreground">Check history:</strong> Kept for 60 days on Free, 90 days on Indie, one year on Nano, and three years on Pro. Older history is deleted automatically. Deleting a single monitor does not delete its history sooner. Write to us if you need that.</li>
                <li><strong className="text-foreground">Daily uptime totals:</strong> Kept for up to three years on every plan. They hold no error messages or page content.</li>
                <li><strong className="text-foreground">Badge views:</strong> Kept for 90 days.</li>
              </ul>
              <p className="text-muted-foreground leading-relaxed">
                You can delete your account on your Profile page. Your account, monitors, alert settings, status
                pages, reports, and email contact are then deleted. Your check history, uptime totals, sign-up
                answers, and badge views follow within 30 days. If you opted out of marketing emails, we keep your
                email address on our opt-out list, so you do not get them if you sign up again.
              </p>
              <p className="text-muted-foreground leading-relaxed">
                We keep emails you sent us and a list of addresses that bounced, complained, or opted out, so we
                do not email them again. Clerk and Stripe keep payment records. Data already sent to Google
                Analytics and Microsoft Clarity is not deleted with your account.
              </p>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">9. Your Rights</h2>
              <p className="text-muted-foreground leading-relaxed">You have the right to:</p>
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground">
                <li>Access and review the personal information we hold about you.</li>
                <li>Request correction of inaccurate information.</li>
                <li>Request deletion of your account and associated data.</li>
                <li>Opt out of SMS alerts at any time by replying STOP or adjusting your settings.</li>
                <li>Opt out of marketing communications by replying "stop" or writing to us.</li>
              </ul>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">10. Cookies and Tracking</h2>
              <p className="text-muted-foreground leading-relaxed">
                We use cookies and similar storage in your browser:
              </p>
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground">
                <li><strong className="text-foreground">Sign-in:</strong> Cookies needed to sign you in and keep you signed in.</li>
                <li><strong className="text-foreground">Google Analytics:</strong> Shows us how the app and website are used. Your first payment is also reported to it, with your account ID.</li>
                <li><strong className="text-foreground">Microsoft Clarity:</strong> Records how pages are used, such as clicks and scrolling.</li>
                <li><strong className="text-foreground">Our own source cookies:</strong> Two cookies remember for up to 400 days which page or campaign first and last brought you here.</li>
                <li><strong className="text-foreground">Meta Pixel:</strong> An advertising tool on our website, exit1.dev. It is not in the app.</li>
              </ul>
              <p className="text-muted-foreground leading-relaxed">
                Status pages on a customer's own domain load no analytics. Our checks add no script or cookie to
                the sites they monitor.
              </p>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">11. Changes to This Policy</h2>
              <p className="text-muted-foreground leading-relaxed">
                We may update this Privacy Policy from time to time. We will notify you of significant
                changes by posting a notice on our website or sending you an email.
              </p>
            </section>

            <section className="space-y-4">
              <h2 className="text-xl font-semibold">12. Contact Us</h2>
              <p className="text-muted-foreground leading-relaxed">
                If you have questions about this Privacy Policy or your personal data, please contact
                us at <a href="mailto:connect@exit1.dev" className="text-primary hover:underline">connect@exit1.dev</a>.
              </p>
            </section>
          </div>
        </PageContainer>
      </div>
      <Footer />
    </div>
  );
}
