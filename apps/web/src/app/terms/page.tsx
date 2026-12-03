import type { Metadata } from 'next';

import { graph, LegalPage } from '@/components/marketing';
import type { LegalSection } from '@/components/marketing';
// See the note on the same import in `app/privacy/page.tsx`: an authoring
// tool for the documents' data rather than part of the public-site kit, so it
// stays off the barrel.
import { LegalLink } from '@/components/marketing/legal-page';
import { absoluteUrl, breadcrumbSchema, REPO_URL, SITE_KEYWORDS, SITE_NAME } from '@/lib/site';
import { takesPayments } from '@/server/billing/payments-live';

/**
 * The terms for the hosted service.
 *
 * ── Two things this document refuses to do ──
 * It does not pretend the product is further along than it is: the availability
 * clause says there is no SLA below an Enterprise agreement, the liability cap
 * states the actual number, and the availability section says what general
 * availability does and does not promise instead of making a maturity claim.
 * And it does not invent the company details these clauses depend on: the
 * entity, its CIN and its registered office are the ones on the public
 * register (Ministry of Corporate Affairs), and the governing law and courts
 * follow from where that office is.
 *
 * The plan table restates the pricing page rather than linking to it, because a
 * price a customer agreed to has to be in the agreement. That is a real
 * duplication, and the two have to be edited together.
 */

const TITLE = 'Terms of service';

const DESCRIPTION =
  'The terms for the hosted xecret service: availability and change, plans and billing, your account and your tokens, the AGPL and MIT licences, and liability.';

const UPDATED = '2026-12-03';
/**
 * The day it was written: this version corrects what §Your content says about
 * an older environment on server-side encryption, which an owner or admin can
 * now upgrade in place rather than move to a new environment. It changes no
 * obligation on either side, which is why §Changes says it is not a material
 * change. Ship it the day it is deployed: if the build carrying it goes out
 * later, move both dates to that day. The versions before it (1 December, one
 * plan per organisation; 27 November, the trials; 23 November, the company and
 * the encryption; 3 November 2026, the plan limits) are in §Changes too.
 */
const EFFECTIVE: string | null = '2026-12-03';

const CANONICAL = absoluteUrl('/terms');

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  keywords: [
    'xecret terms of service',
    'secret manager terms',
    'agpl hosted service',
    'hosted secret manager terms',
    ...SITE_KEYWORDS,
  ],
  alternates: { canonical: CANONICAL },
  openGraph: {
    type: 'website',
    url: CANONICAL,
    siteName: SITE_NAME,
    title: `${TITLE} · ${SITE_NAME}`,
    description: DESCRIPTION,
  },
  robots: { index: true, follow: true },
};

/**
 * ── Two versions of the billing clauses ──
 * Whether a card is collected depends on the deployment, and this page asks
 * rather than assumes (`takesPayments`, `server/billing/payments-live.ts`): a
 * self-hoster, this deployment before Dodo is live, and a staging rehearsal in
 * Dodo's test mode all keep the no-charge wording — nothing is charged. A
 * deployment taking real payments (P12) says how paying works instead, and
 * states the proration and credit behaviour as Dodo actually applies it
 * (`server/billing/client.ts`, `PlanChange.proration`). The live wording is
 * the owner's to review with counsel before payments go live.
 */
function summaryFor(paymentsLive: boolean): readonly string[] {
  return [
    'No SLA below an Enterprise agreement, no warranty, and APIs that change as the product does. Keep your own copy of anything you cannot rebuild.',
    paymentsLive
      ? 'Paid plans are bought by an organisation’s owner, at the checkout of Dodo Payments, our merchant of record. A declined card never stops a build.'
      : 'No card is collected and nothing is charged. Each plan’s limits have applied since the version of 3 November 2026 was published; nothing starts charging without telling you first.',
    'Your secret values are end-to-end encrypted, so we cannot read them, or recover them. You are responsible for your account, your passphrase and recovery codes, and your tokens, including revoking one when a laptop or a CI system goes away.',
    'The server is AGPL-3.0 and the CLI is MIT. Running it yourself is governed by those licences, not by these terms, and we receive nothing from your deployment.',
    paymentsLive
      ? 'Our total liability is capped at the greater of what you paid us in the last twelve months and US$100. Read section 13 before you store something whose loss would be catastrophic.'
      : 'Our total liability is capped at US$100 while you are paying us nothing. Read section 13 before you store something whose loss would be catastrophic.',
  ];
}

/** The billing clauses that read differently once payments are live; see `summaryFor`. */
function billingClauses(paymentsLive: boolean) {
  return {
    opening: paymentsLive
      ? 'Paid plans are bought from an organisation’s billing page, by one of its owners, at the checkout of Dodo Payments. Dodo is the merchant of record: it takes the payment, charges the tax your country requires and issues the invoice, and its own terms apply to the purchase. The prices below are the published ones; the checkout shows the price in your currency before you pay.'
      : 'No card is collected and nothing is charged on this service today. The limits of each plan below have applied since the version of 3 November 2026 was published, and the prices below are the ones a paid plan is billed at once billing starts.',
    billing: paymentsLive
      ? 'Paid plans are billed in advance, per member, for the term the owner chooses: monthly, or yearly at the lower per-member rate. When somebody joins, the difference for the rest of the current period is charged at once; when somebody leaves, the difference for the rest of the period is kept as credit on the organisation’s billing account with Dodo Payments and used against its next charges. It is not paid back to the card. Moving to a higher plan, or from monthly to yearly, takes effect at once: the unused part of the current period is credited, and a new period at the new price starts that day. Moving to a lower plan takes effect at the end of the period already paid for. A trial that runs to its end is charged only after the owners have been emailed three days and one day before it; moving to a higher plan, or from monthly to yearly, during a trial ends the trial there and is charged at once, as any move up is. Each organisation, and each person’s account, has one free trial: a later subscription, for that organisation or by that person for any organisation, starts with a paid period. A trial that ends without a payment (no card, or a first charge that is declined) puts the subscription on hold with the plan still working for 2 days, after which the organisation returns to Free. A yearly term is paid up front and is not refunded part-way through if you leave. Prices exclude VAT and sales tax, which Dodo Payments adds where they are due.'
      : 'When billing starts, we will tell you before it applies to your organisation and you will have to enter a card yourself. Nothing moves from free to charged silently. Paid plans are then billed in advance, per member, for whichever term you choose: monthly, or yearly at the lower per-member rate. A yearly term is paid up front and does not pro-rate if you leave part-way through it. Prices exclude VAT and sales tax, which we add where we are required to charge it.',
    refunds: paymentsLive
      ? 'Refunds: your statutory rights apply in full. Beyond those, we do not refund part-months, and credit left by a member who leaves or a plan change is applied to the organisation’s next charges rather than paid back. A refund we agree to is made by Dodo Payments, to the card that paid.'
      : 'Refunds: nothing has been charged, so there is nothing to refund. Once billing starts, your statutory rights apply in full; beyond those, we do not refund part-months.',
    liability: paymentsLive
      ? 'Our total liability for all claims relating to the service in any twelve-month period is capped at the greater of the fees you paid us for the service in that period and US$100.'
      : 'Our total liability for all claims relating to the service in any twelve-month period is capped at the greater of the fees you paid us for the service in that period and US$100. While you pay us nothing, that cap is US$100.',
  };
}

function sectionsFor(paymentsLive: boolean): readonly LegalSection[] {
  const clauses = billingClauses(paymentsLive);
  return [
    {
      id: 'agreement',
      heading: 'The agreement',
      paragraphs: [
        <>
          These terms are between Playxoft Studios Private Limited (&ldquo;Playxoft&rdquo;), a
          company incorporated in India with corporate identity number U58203TN2025PTC178070, whose
          registered office is at 19B/1, Ananthapettai Street, Kanchipuram, Tamil Nadu 631501,
          India, and you. By creating an account, signing in, or using the CLI, the API or this
          website against our hosted service, you accept them. If you do not accept them, do not use
          the service.
        </>,
        'If you accept them on behalf of a company, you are telling us you have the authority to bind it, and “you” means that company from then on.',
        <>
          Two documents sit alongside these terms and are part of the deal:{' '}
          <LegalLink href="/privacy">the privacy policy</LegalLink>, and{' '}
          <LegalLink href="/docs/security/trust-model">what xecret can and cannot see</LegalLink>.
          Read the second one before you store a real credential. It is the document that says
          exactly what we can read, and what we cannot.
        </>,
      ],
    },
    {
      id: 'eligibility',
      heading: 'Eligibility',
      paragraphs: [
        'You must be at least 16 and able to enter into a contract. You must not be barred from using the service by the sanctions or export-control laws that apply to either of us, and you must not be using it from a jurisdiction we are prohibited from serving.',
        'One person, one account. Accounts are not shared: a colleague gets their own account and a role. That is not bureaucracy: a shared login makes every row of the audit log attribute an action to the wrong person, which is the one thing the log exists to prevent.',
      ],
    },
    {
      id: 'account',
      heading: 'Your account, and keeping it secure',
      paragraphs: [
        'You are responsible for what happens under your account, and for everything any credential you created can reach.',
        [
          <>
            <strong className="text-fg font-medium">Your sign-in.</strong> WorkOS verifies it on our
            behalf, so if your email account, your Google account or your company&rsquo;s single
            sign-on account is compromised, your xecret account is too. Turn on two-factor
            authentication wherever you sign in from.
          </>,
          <>
            <strong className="text-fg font-medium">Your passphrase and recovery codes.</strong>{' '}
            They unlock the keys your secret values are encrypted under, and they never leave your
            device, so we cannot reset or recover them. If you lose your passphrase, every recovery
            code and every passkey, what only you could open is gone; a teammate who still holds an
            environment&rsquo;s key can share it with you again. Choosing a guessable passphrase, or
            losing your recovery codes, is not a failure of the service.
          </>,
          <>
            <strong className="text-fg font-medium">Your tokens.</strong> CLI tokens and service
            tokens act as you within their scope. Scope them narrowly, give them an expiry, and
            revoke them the moment a laptop is lost or a CI system is retired. Revocation is
            immediate: the CLI never falls back to its offline cache when we refuse a token. A copy
            already cached on a machine stays readable there, offline, for as long as that machine
            keeps it, which is why removing somebody should be followed by rotating what they could
            read.
          </>,
          <>
            <strong className="text-fg font-medium">Your members.</strong> Removing somebody who has
            left is your job, and so is reviewing who holds production access. The tools are there;
            the decision is yours.
          </>,
        ],
        <>
          Tell us as soon as you believe an account or a token has been compromised. The{' '}
          <LegalLink href="/docs/security/audit-log">audit log</LegalLink> is what tells you what it
          reached; rotating the underlying credential at its source is what actually ends the
          exposure. Revoking a token does not un-leak a value it has already read.
        </>,
      ],
    },
    {
      id: 'acceptable-use',
      heading: 'Acceptable use',
      paragraphs: [
        'Do not:',
        [
          'use the service unlawfully, or to store credentials you are not entitled to hold;',
          'attack it: no probing for vulnerabilities outside the disclosure process, no denial of service, no attempt to reach another organisation’s data;',
          'work around a rate limit or a plan limit, or automate the creation of accounts;',
          'resell the hosted service or run it as a service for third parties under our name (running the software yourself is governed by the AGPL, and section 10 says what that means);',
          'upload malware, or use the service to distribute it;',
          'misrepresent who you are, or use somebody else’s account.',
        ],
        <>
          Security research is welcome through the process in{' '}
          <LegalLink href={`${REPO_URL}/blob/main/SECURITY.md`}>SECURITY.md</LegalLink>. Testing
          against your own organisation, in a way that does not degrade the service for anybody
          else, is not a breach of this section.
        </>,
        'We may investigate suspected abuse and take reasonable steps to stop it, including suspending an account. Where we can tell you what happened and why, we will.',
      ],
    },
    {
      id: 'your-data',
      heading: 'Your content, and your own compliance',
      paragraphs: [
        'Your secrets, your names, your structure and your audit history are yours. We claim no ownership of them. You grant us only the licence we need to run the service: to store, transmit, back up, and display that content to the people you have authorised, and, for an older environment still on server-side encryption, to encrypt and decrypt its values on your instruction. Values and notes in an end-to-end encrypted environment reach us already encrypted, and we have no means to decrypt them.',
        'What you store is your decision, and so is whether you are permitted to store it. If personal data ends up inside a secret value, you are its controller and we process it on your instructions. If you are subject to a regime with specific requirements (PCI DSS, HIPAA, a sector regulator, a customer contract), decide whether this service meets them before you store anything under it. We hold no certification and publish no attestation, and we would rather write that sentence than let you assume otherwise.',
        <>
          Read <LegalLink href="/docs/security/trust-model">the trust model</LegalLink> first.
          Secret values and notes are end-to-end encrypted: they are encrypted on your devices, and
          we hold no key that can decrypt them. The exception is an environment created before
          end-to-end encryption became the default and not yet upgraded: it still uses server-side
          encryption, which we can decrypt, until an owner or admin upgrades it to end-to-end
          encryption in place, and it says so on screen. Secret names, structure and audit history
          are not encrypted that way, so keep anything confidential out of a name. And because we
          cannot decrypt your values, we cannot recover them either: if everybody who holds an
          environment&rsquo;s key loses access to it, its values are gone, for us as much as for
          you.
        </>,
      ],
    },
    {
      id: 'availability',
      heading: 'Availability and change',
      paragraphs: [
        'This section sets out what we promise about availability and change, and what we do not.',
        [
          <>
            <strong className="text-fg font-medium">No SLA</strong> unless an Enterprise agreement
            adds one in writing. There is no uptime commitment on Free, Pro or Team, and there will
            never be one on the free tier.
          </>,
          <>
            <strong className="text-fg font-medium">Change.</strong> APIs, CLI flags, data shapes
            and the dashboard change as the product develops. We announce a breaking change in the
            repository before it ships wherever we reasonably can.
          </>,
          <>
            <strong className="text-fg font-medium">Maintenance and migration.</strong> We may
            migrate data between regions or schema versions, and take the service down to do it.
          </>,
          <>
            <strong className="text-fg font-medium">Features may be changed or removed</strong>,
            including ones you rely on. Where we reasonably can, we say so before we do.
          </>,
          <>
            <strong className="text-fg font-medium">Keep your own copy</strong> of anything you
            cannot rebuild. <code className="text-fg font-mono text-[0.9em]">xecret pull</code>{' '}
            exists; use it before a change you could not undo.
          </>,
        ],
        'Design for this service being unavailable. The CLI’s offline cache exists for exactly that reason, and a deploy pipeline whose only path to a credential is a live API call to one hosted service is a pipeline with a single point of failure you chose.',
      ],
    },
    {
      id: 'plans',
      heading: 'Plans, prices and billing',
      paragraphs: [
        clauses.opening,
        [
          <>
            <strong className="text-fg font-medium">Free: $0, forever.</strong> 2 free organisations
            per account, each with 5 projects, 3 members, 3 environments per project, 250 secrets in
            each, 10 service tokens, 2 CLI devices per member, no webhooks, 7 days of audit history,
            community support on GitHub. A further Free organisation an account creates waits for a
            paid plan before it can be used, and an account can hold one such organisation at a
            time.
          </>,
          <>
            <strong className="text-fg font-medium">Pro: $8 per member per month</strong>, or $5 per
            member per month billed yearly. 25 projects, 10 environments per project, 1,000 secrets
            in each, unlimited members, 50 service tokens, 5 CLI devices per member, 3 webhooks, 30
            days of audit history, 200,000 secret fetches a month, email support.
          </>,
          <>
            <strong className="text-fg font-medium">Team: $19 per member per month</strong>, or $12
            per member per month billed yearly. Everything in Pro, plus 60 projects, 25 environments
            per project, 5,000 secrets in each, 250 service tokens, 10 CLI devices per member, 25
            webhooks, 180 days of audit history, 1,000,000 secret fetches a month, roles and
            per-environment access, and priority support with a one-business-day response target.
          </>,
          <>
            <strong className="text-fg font-medium">Enterprise: custom.</strong> Everything in Team,
            without the project, environment, secret, token, device or webhook ceilings, plus a year
            of audit history, invoiced billing, a self-hosting support contract, a named contact,
            and a contractual SLA. SAML single sign-on is included at this tier.
          </>,
          <>
            <strong className="text-fg font-medium">Add-ons, charged per connection.</strong> SAML
            single sign-on is $199 per connection per month from Team, and is included with
            Enterprise. It is billed per identity-provider connection rather than per member.
            Directory sync (SCIM) is included with Enterprise and is not sold below it. Neither is
            built yet, and nothing is charged for either until it is.
          </>,
          <>
            <strong className="text-fg font-medium">Self-hosted: free, always.</strong> The whole
            server under AGPL-3.0 on your own infrastructure, with no feature held back. Support is
            the community, or an Enterprise contract.
          </>,
        ],
        'Each plan covers the one organisation it is bought for: every organisation on a paid plan is billed on its own, and an account may hold as many of them as it pays for.',
        'Team is billed from a minimum of 3 members and Enterprise from 10, whatever the number of people actually in the organisation. Below the minimum you are billed for it; you are never prevented from running with fewer. Free and Pro have no minimum.',
        clauses.billing,
        <>
          Cancelling stops the next renewal, and the organisation returns to Free at the end of the
          period you have paid for.
          {paymentsLive
            ? ' A subscription whose payment fails is put on hold, with the plan still working, and if it is still unpaid after 14 days on hold the organisation returns to Free in the same way (or after 2 days, when the hold follows a free trial that ended without any payment).'
            : ''}{' '}
          The limits above have applied since the version of 3 November 2026 was published. Once an
          organisation is at one, the next project, environment, secret, service token, CLI device,
          webhook or member past it is refused, and the refusal names the plan that would allow it
          {paymentsLive ? ', which an owner can move to from the billing page' : ''}. Reaching a
          limit, or a plan lapsing, deletes none of the organisation&rsquo;s projects, environments,
          secrets or tokens: they stay readable and editable, and only adding more is refused. An
          organisation waiting for a paid plan deletes nothing and stays readable: its secrets are
          still served in the dashboard, to the CLI and to service tokens, and the people it already
          admits can still be given the keys to what they may read. Until a plan is bought for it,
          it refuses every other change except buying a plan, deleting the organisation, and taking
          access away: removing or suspending members and lowering their roles, revoking tokens,
          grants and invitations, rotating keys, and switching webhooks off. An organisation that
          drops back to Free from a paid plan waits only when the account that created it already
          has two other Free organisations open. A lower plan does stop three things. On a plan that
          allows no webhooks, existing webhook endpoints are kept but paused: they send nothing, and
          cannot be edited, switched back on or tested until the plan allows them again, though
          switching one off or deleting it is never refused. On a plan without new-address read
          alerts, the alerts stop: new addresses reading an environment are not recorded and no
          alert or digest is sent until the plan includes them again. And any other feature the plan
          does not include, such as personal overrides or secret templates, keeps working as it was
          set but cannot be changed or added to, though what was set can always be removed. The
          current numbers are on <LegalLink href="/pricing">the pricing page</LegalLink>, and if
          they ever disagree with this section, this section is the one you agreed to.
        </>,
        clauses.refunds,
      ],
    },
    {
      id: 'suspension',
      heading: 'Suspension, termination, and what happens to your data',
      paragraphs: [
        <>
          You can stop at any time: delete the organisation, or delete your account from Settings.{' '}
          <LegalLink href="/privacy#retention">The privacy policy</LegalLink> describes exactly what
          deletion does, what survives it, and why the audit trail is the part that survives.
        </>,
        'We may suspend or terminate an account that breaches these terms, that is being used to attack the service or another user, or where the law requires it. Except where the abuse is serious or continuing, or where the law forbids it, we will tell you first and give you a chance to put it right.',
        <>
          If we discontinue the service, or terminate your access to it, you get at least 30 days to
          export what you have. Export is{' '}
          <code className="text-fg font-mono text-[0.9em]">xecret pull</code> and the{' '}
          <LegalLink href="/docs/api/reference">HTTP API</LegalLink>, and both work on the free
          tier. We will still provide an export on request after a termination for abuse, unless the
          law prevents us.
        </>,
        'The clauses meant to outlive this agreement do: intellectual property, disclaimers, limitation of liability, indemnity, and governing law.',
      ],
    },
    {
      id: 'ip',
      heading: 'Intellectual property and licences',
      paragraphs: [
        'The server is licensed under the GNU Affero General Public License v3.0. The CLI is MIT. Those licences are what govern the software, they are in the repository, and nothing on this page narrows a right either of them grants you.',
        'These terms govern the hosted service we operate: the account, the availability, the support and the price. They are not a software licence.',
        'The xecret name, the Playxoft name and our logos are ours. An open-source licence covers code, not trade marks: fork the software freely, and do not present the fork as xecret.',
        'Feedback: if you send us a suggestion, we may use it without owing you anything for it. Do not send anything confidential in a public issue.',
      ],
    },
    {
      id: 'self-hosting',
      heading: 'Self-hosting',
      paragraphs: [
        'Running your own instance is governed by the AGPL-3.0, not by these terms. You do not need our permission, we make no promises about your deployment, and we receive nothing from it: no telemetry, no phone-home, no licence check.',
        <>
          The AGPL&rsquo;s network clause applies to you in turn: if you offer a modified version to
          users over a network, they are entitled to the source of your modifications.{' '}
          <LegalLink href="/docs/self-hosting">The self-hosting guide</LegalLink> walks through the
          deployment and is blunt about what running it asks of you, including custody of the
          server&rsquo;s root key.
        </>,
      ],
    },
    {
      id: 'third-party',
      heading: 'Third-party services',
      paragraphs: [
        <>
          The hosted service depends on Cloudflare, a managed PostgreSQL provider, WorkOS for
          identity, {paymentsLive ? 'Dodo Payments for payments, ' : ''}and an email provider. Their
          terms govern their part, and an outage at any of them is an outage here.{' '}
          <LegalLink href="/privacy#sub-processors">The privacy policy</LegalLink> names each of
          them and says what it processes.
        </>,
        'Anything you connect xecret to (your CI system, your cloud provider, your own applications) is between you and them. We are not responsible for what a third party does with a secret you gave it access to.',
      ],
    },
    {
      id: 'warranty',
      heading: 'No warranty',
      paragraphs: [
        'The service is provided “as is” and “as available”, with no warranty of any kind, express or implied, including any implied warranty of merchantability, fitness for a particular purpose, title, or non-infringement. We do not warrant that the service will be uninterrupted, that it will be error-free, or that it will preserve any particular data. The AGPL and the MIT licence disclaim warranties for the software itself in the same way.',
        'Where a jurisdiction does not allow a warranty to be excluded, the exclusion applies to the maximum extent that jurisdiction allows. Nothing here excludes liability for death or personal injury caused by negligence, for fraud or fraudulent misrepresentation, or for anything else that cannot lawfully be excluded.',
      ],
    },
    {
      id: 'liability',
      heading: 'Limitation of liability',
      paragraphs: [
        'To the maximum extent the law allows, neither party is liable for indirect, incidental, special, consequential or punitive damages, or for lost profits, lost revenue, lost goodwill, or the cost of substitute services, however caused.',
        clauses.liability,
        'That is a real number, printed here rather than buried, because it is the number that should decide what you store. You are responsible for keeping your own copy of anything you cannot afford to lose, and for rotating a credential you believe has been exposed. Section 6 is not a formality.',
      ],
    },
    {
      id: 'indemnity',
      heading: 'Indemnity',
      paragraphs: [
        'You will indemnify Playxoft against claims, losses and reasonable legal costs arising from your content, from your use of the service in breach of these terms or of the law, or from your infringement of somebody else’s rights.',
        'We will tell you promptly about any such claim, let you control its defence, and cooperate with you at your expense. You will not settle in a way that admits fault on our part, or that imposes an obligation on us, without our written agreement.',
      ],
    },
    {
      id: 'changes',
      heading: 'Changes to these terms',
      paragraphs: [
        'We may change these terms. The date at the top of the page changes with them, and the history is the git history of the repository this page lives in: you can see what it said before without taking our word for it.',
        'For a material change we will give notice by email to organisation owners and in the product before it takes effect, 30 days ahead where we reasonably can. Continuing to use the service after a change takes effect is acceptance of it. If you do not accept a change, delete your account: before the change takes effect, where we gave notice of it; or, where a change took effect on publication without notice, before you use the service again.',
        // The sentence the legal-date guard reads is the first one, the same on
        // both versions of the page: this version takes effect the day it was
        // written whether or not payments are taken. What the 27 November one
        // says about trials still follows the clauses it describes, which
        // render only once payments are live.
        <>
          The version of 3 December 2026 is not a material change. It corrects what{' '}
          <LegalLink href="#your-data">Your content, and your own compliance</LegalLink> said about
          an older environment still on server-side encryption: an owner or admin can now upgrade
          one to end-to-end encryption in place, where the version before it said its values had to
          be copied out by hand. Nothing anybody pays for, holds or has agreed to changes.
        </>,
        <>
          The version of 1 December 2026 was not a material change either. It said that a plan
          covers the one organisation it is bought for, with every organisation on a paid plan
          billed on its own. Before it, how many organisations an account could hold followed the
          best plan among the ones it had created: one on Free, three on Pro and ten on Team. Now
          every account gets two Free organisations and as many paid ones as it pays for. That is
          one more for an account on Free alone, and can be fewer for an account that held a paid
          plan, whose organisations beyond its paid ones and two Free ones now need plans of their
          own. A Free organisation past the two can still be created, and waits for a paid plan
          before it can be changed. It also set Team at 60 projects. When it was published no
          organisation was on a paid plan billed through live payments, and no account held more
          than one Free organisation it had created, so it changed nothing anybody pays for or
          already holds.
        </>,
        <>
          The version of 27 November 2026 was not a material change either.{' '}
          {paymentsLive ? (
            <>
              It said how free trials work from then on: one per organisation and one per
              person&rsquo;s account, and a trial that ends without any payment returns the
              organisation to Free after 2 days on hold rather than 14. When it was published no
              subscription was in a trial or on hold, so it changed no arrangement anybody already
              had; a trial started after it is started under it. Nothing you had paid for, and
              nothing a paying subscription gets, changed: a subscription that has paid still has 14
              days on hold before it ends.
            </>
          ) : (
            <>
              It changed nothing this page says while no payment is taken: it added how free trials
              will work once payments are taken, which this page states from that day.
            </>
          )}
        </>,
        <>
          The version of 23 November 2026 was not a material change either. It named the company you
          are agreeing with and how to reach it, and the law and the courts the version before it
          already pointed to without naming them: the law of India, where that company is
          established, and the courts at Kanchipuram, where its registered office is. It described
          the service as it stood, and added two things we owe you: we announce a breaking change,
          and the removal of a feature, before it happens wherever we reasonably can. It described
          the end-to-end encryption the product already used, which narrows what we are able to read
          rather than widening it. Nothing you owed us changed, and neither did your right to the
          protection of the law where you live, or to bring proceedings there.
        </>,
        <>
          The version of 3 November 2026 was a change made without that notice, and took effect on
          its publication. The version before it said, of an organisation whose plan lapsed:
          &ldquo;we will tell you what exceeds the Free limits and give you a reasonable window to
          bring the organisation under them or export it&rdquo;. Since then, neither of those is
          provided for the limits under{' '}
          <LegalLink href="#plans">Plans, prices and billing</LegalLink>: we do not tell you in
          advance what exceeds a limit, and there is no window before a limit applies. Each has
          applied since that version was published. What a limit does, and does not do, to what an
          organisation already holds is set out in that section.
        </>,
      ],
    },
    {
      id: 'law',
      heading: 'Governing law and disputes',
      paragraphs: [
        'These terms are governed by the laws of India, where Playxoft is established, without regard to their conflict-of-laws rules.',
        'Disputes go to the competent courts at Kanchipuram, Tamil Nadu, India. If you are a consumer, nothing here deprives you of the protection of the mandatory law of the country you live in, or of your right to bring proceedings there.',
        'Before filing anything, tell us what the problem is. Most disputes about a developer tool are a misunderstanding that one honest message resolves faster than either of us could file a claim.',
      ],
    },
    {
      id: 'contact',
      heading: 'Contact, and the small print',
      paragraphs: [
        <>
          Email <LegalLink href="mailto:support@playxoft.com">support@playxoft.com</LegalLink>, or
          write to Playxoft Studios Private Limited, 19B/1, Ananthapettai Street, Kanchipuram, Tamil
          Nadu 631501, India. For a question that is not about your own account, you are welcome to{' '}
          <LegalLink href={`${REPO_URL}/issues`}>open an issue on GitHub</LegalLink>. To report a
          vulnerability, follow{' '}
          <LegalLink href={`${REPO_URL}/blob/main/SECURITY.md`}>SECURITY.md</LegalLink> rather than
          opening a public issue.
        </>,
        [
          <>
            <strong className="text-fg font-medium">Entire agreement.</strong> These terms, the
            privacy policy, and any written order between us are the whole agreement about the
            hosted service, and they replace anything said before it.
          </>,
          <>
            <strong className="text-fg font-medium">Severability.</strong> If a clause turns out to
            be unenforceable, the rest of the agreement stands.
          </>,
          <>
            <strong className="text-fg font-medium">No waiver.</strong> Not enforcing something once
            does not give up the right to enforce it later.
          </>,
          <>
            <strong className="text-fg font-medium">Assignment.</strong> You may not assign these
            terms without our consent. We may assign them to a successor of the business, and will
            tell you if we do.
          </>,
          <>
            <strong className="text-fg font-medium">No agency.</strong> Nothing here creates a
            partnership, an agency, or an employment relationship.
          </>,
          <>
            <strong className="text-fg font-medium">Force majeure.</strong> Neither party is liable
            for a failure caused by something genuinely outside its control.
          </>,
        ],
      ],
    },
  ];
}

const STRUCTURED_DATA = graph(
  {
    '@type': 'WebPage',
    '@id': `${CANONICAL}#page`,
    name: `${TITLE} · ${SITE_NAME}`,
    url: CANONICAL,
    description: DESCRIPTION,
    inLanguage: 'en',
    ...(EFFECTIVE === null ? {} : { datePublished: EFFECTIVE }),
    dateModified: UPDATED,
    isPartOf: { '@id': absoluteUrl('/#website') },
    publisher: { '@id': absoluteUrl('/#organization') },
    about: { '@id': absoluteUrl('/#organization') },
  },
  breadcrumbSchema([{ name: TITLE, path: '/terms' }]),
);

export default async function TermsPage() {
  const paymentsLive = await takesPayments();
  return (
    <LegalPage
      eyebrow="Legal"
      title="Terms of service"
      description="The agreement for the hosted xecret service: what we owe you, what you owe us, and which parts are governed by the AGPL instead."
      updated={UPDATED}
      effective={EFFECTIVE}
      summary={summaryFor(paymentsLive)}
      sections={sectionsFor(paymentsLive)}
      structuredData={STRUCTURED_DATA}
    />
  );
}
