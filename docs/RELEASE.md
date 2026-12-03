# FrankN release notes and remaining setup

This is a development build, not a production release. The authorized anonymous-permission repair was applied separately on 3 December 2026. The feature migrations, invitations, email delivery, storage setup and access cutover below have NOT been applied to production.

## Local review

Run `npm ci`, `npm test`, `npm run check`, `npx deno check supabase/functions/frankn-api/index.ts`, and `npm run test:browser`. The browser checks use an isolated headless Chrome session with external requests blocked. Run `npm run preview` and open `http://127.0.0.1:4176/frank-n-hotel-admin.html`. The preview stays on this computer; data disappears when the server restarts. Its role selector is synthetic authentication and is never included in production configuration.

`fixtures/catalog.json` contains public room information for testing. Maximum guest counts of four are preview assumptions, not approved hotel capacities. The example bank account is deliberately fictional. Never import the fixture or local staff seed into production.

## Permissions

| Account | Allowed work | Limits |
| --- | --- | --- |
| Technical Administrator, crest35studio@gmail.com | Bank instructions, appoint managers/payment verifiers, staff access, delivery and audit review | The website developer, not the hotel owner; no routine guest-booking access by default |
| Manager | Booking follow-up, availability release, confirmation, amendments, room categories/rates/publication, routine staff, earlier records | Cannot change bank instructions or grant privileged access; payment verification needs explicit permission |
| Reservations | Booking follow-up, replacement guest link, enquiries and earlier records | Cannot publish prices, approve availability, confirm bookings, or verify payment without explicit permission |
| Payment verifier | Read limited payment details and record matched receipts | Cannot edit bank details, prices, room choices, personal contacts or staff |
| Content assistant | Edit existing room drafts and upload photos | Cannot create categories, change prices, publish, or read bookings |

Every API request checks current membership. Technical, manager and payment-verification accounts must complete TOTP sign-in. Invitations remain pending for seven days, but the Supabase email sign-in link has its own shorter expiry. Suspended access can be restored deliberately; unaccepted invitations can be reissued. Lost-authenticator recovery requires the technical administrator to verify identity through an agreed channel, revoke old sessions, then reset the factor through the provider console. This recovery has not been tested against live accounts.

## Release prerequisites

1. Obtain the hotel-approved individual manager and payment-verifier email addresses. `franknhotelsroyal@gmail.com` is the alert inbox; it is not automatically assigned an admin role. Create/verify the technical identity through Supabase Auth first. The last live inspection found no Auth user for crest35studio@gmail.com.
2. Confirm current room names, rates, real capacity limits, descriptions and photographs. Prepare production catalogue rows from that approved information. Existing 16 bookings stay in their original table and appear under Earlier bookings; they are not relabelled as verified payments.
3. Configure an approved sender domain and email provider. The included adapter uses Resend; no account, credentials, purchase or domain settings have been configured. Set `RESEND_API_KEY` and `MAIL_FROM` server-side. The Gmail address is a recipient, not an authenticated sending domain. Separately configure Supabase Auth SMTP for password resets and verify actual receipt.
4. Set `SITE_URL=https://franknhotelsroyal.com.ng`, explicit `ALLOWED_ORIGINS` if needed, a random `BOOKING_LINK_SECRET` of at least 32 characters, and a separate `NOTIFICATION_WORKER_SECRET`. Keep all secrets in the provider's secret store. Supabase supplies its URL and service-role secret to the function runtime. Only public connection settings go in assets/config.js.
5. Back up current data, grants/policies and source before release. Inspect storage.objects policies to ensure no client role can upload/update/delete room-photos directly. The photo bucket is public for reading, with WebP-only uploads limited to 700 KB; the Edge Function authorizes uploads.
6. Apply all additive migrations to a hosted development database, then test real Auth, MFA, upload, Realtime and scheduled delivery. PGlite tests exercise PostgreSQL logic but do not emulate these hosted services.
7. Configure production Auth: no public signup; confirmed email identities; 12-character minimum password; TOTP enrollment and verification enabled; exact production admin redirect URLs including the invitation setup URL. The checked-in config is for local development and does not change hosted Auth settings.
8. Verify immediate notification attempts and scheduled retries with approved test recipients. `ops/notification-schedule.sql` calls the worker only when work is due; enable pg_cron/pg_net and store its dedicated secret in Vault first. Follow the [Supabase scheduling guidance](https://supabase.com/docs/guides/functions/schedule-functions). The worker claims five jobs at a time, retries up to five attempts and exposes failures for review. “Sent” means provider acceptance, not inbox delivery. Provider idempotency has a limited retention period; inspect prior delivery before manually retrying an old ambiguous failure.
9. Review desktop and actual-phone operation, including invitation/password reset, authentication recovery, private guest links from email, banking instructions, expiry/replacement, concurrent edits, photo appearance and existing contact/newsletter/concierge submissions.
10. Obtain production publication approval for the exact reviewed revision. In a coordinated release, apply `ops/upgrade-access-cutover.sql` to remove the older broad authenticated permissions, retain constrained public enquiries/chat/signup intake, and disable the old direct booking-insert path. Then deploy the function and static files with `enabled:true`. Do not invite staff while the older broad permissions remain. Verify every role with real sessions and direct API checks.

## Behavior and operational limits

- New bookings atomically save the request and queue management plus guest acknowledgements. Management checks the local hotel system before releasing the amount and bank instructions in the existing booking form. The panel does not track live date inventory or reserve a local room automatically.
- “I've made payment” records a claim and queues acknowledgements. A permitted verifier must match the actual bank receipt. Only a manager can confirm after verification and a local reservation reference.
- Issued prices and bank instructions are snapshots. Later rate or bank changes affect new quotes/instructions; older payment instructions remain traceable. The technical administrator must handle already-issued instructions deliberately if a bank account must cease accepting transfers.
- Room changes are reviewed before replacing existing details. Agreed totals and required payments are explicit. Refunds/credits stay in the hotel's existing accounting process; automatic refunds are not implemented. Email-address corrections require identity checking and a separately reviewed support process; the guest cannot redirect the private link to an arbitrary address.
- Declining a change requires a separate guest-facing reason of 5–500 characters. The guest page displays the decision and reason; the queued update email retains that decision even if a later request is reviewed before delivery. The existing booking details and recorded payments stay unchanged. Internal follow-up notes remain private and are never used to backfill historical decline reasons. A new request clears the previous decision banner while the audit history retains it.
- Published rates are fetched from one source. Open pages receive the catalogue revision via Realtime; a visible-page minute refresh and focus refresh recover missed events. Every submitted quote is checked against the current rate, so stale prices cannot silently become bookings. “Immediate” does not imply a guaranteed refresh deadline during a network outage.
- Photographs are resized to at most 1600 by 1200 pixels and compressed before upload. Removing a photo from a draft does not immediately delete the stored object, because an older published version may still use it. Schedule manual review of orphaned uploads; no automatic deletion of live assets.
- Email delivery is implemented but unconfigured; SMS is deferred. No SMS service or paid subscription has been created.
- Guest links expire after 30 days; staff can replace one to the saved address, revoking earlier links. Guests should keep links private. Audit details retain changes; the routine activity view exposes summaries. Agree a guest-data retention period before release.

## Rollback

Keep the new tables and audit/outbox records if a release must be stopped. Stop notification scheduling if necessary and disable new booking intake with a clear contact message. Restore the reviewed static source without deleting newly received requests. An old admin cannot run after the role-aware access cutover without a deliberate, separately reviewed permissions rollback; never restore anonymous private-data access. Reconcile requests received during any cutover with the local hotel system.

The staff operating manual is a separate follow-up after the workflows are accepted and provider/account setup is verified.
