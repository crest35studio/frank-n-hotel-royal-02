# FrankN website administration upgrade

Development branch; production release is separate. The hotel keeps its local reservation system. This panel manages the website and online requests only.

Confirmed requirements:
- Technical Administrator: crest35studio@gmail.com. This is the website developer, not the hotel business owner. Only this account may edit bank instructions.
- Management notifications: franknhotelsroyal@gmail.com.
- Staff check local availability before releasing bank instructions in the last section of the existing booking form.
- Guest payment declaration means reported, never verified. Staff confirmation requires verified payment and local availability.
- Individual invited staff accounts, predefined permissions, suspension and durable audit history.
- Draft/preview/publish room categories and optimized photos; one published rate source for all booking paths.
- Email acknowledgment and private link to the same booking; reviewed room/date amendments; no duplicate booking on resume.

Implementation boundaries:
- Build and test in isolation. No real guest records, emails, staff invitations or production migrations during preview.
- No local hotel system integration or claims of live date inventory.
- No automatic refunds or silently repricing existing reservations.
- Payment amount is entered by the manager when releasing payment; no deposit policy is invented.
- Email first. SMS is deferred pending a provider and cost decision.
- Operations manual follows acceptance of the final workflows; this file is engineering context, not that manual.

Release gates and setup details are tracked in RELEASE.md. The live schema/permissions and existing Auth-user count have been inspected, and the separately authorized anonymous-permission repair was applied. Earlier records stay in place. Hosted authentication, notification delivery, storage and actual-phone acceptance still require verification before publication.
