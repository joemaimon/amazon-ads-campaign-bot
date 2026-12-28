# Amazon Ads campaign bot

Source snapshot of the campaign manager, Amazon reporting adapters, profit monitor, keyword research and trials, and offline bid planner.

Run the offline planner tests with Node.js 24:

    node --test automation-engine.test.mjs

The live job requires local configuration, SKU economics, an approved campaign registry, Amazon credentials and reporting inputs. The sanitized adapters expect a private per-SKU Royalty rate column and an expectedAccountName setting for the offline planner. Scheduling and deployment remain local.

## Product-page review

`ProductTargetReview.ps1` contains the read-only screening logic shared by the daily email and workbook. Dot-source it in PowerShell and call `Get-ProductTargetReview $comparison $pilotSettings $knownAsins`. It returns up to five eligible ASIN searches ranked by mature cost per purchase. Supply the CPA target and owned ASINs locally. The private reporting job handles delivery.

## Search protection

Set `ownerPilot.protectedBrandTerms` in private configuration to the brand and its common spellings. Off-product negative exact suggestions skip branded queries, normalized queries with a promoted pilot purchase, and historical converting queries mapped to an ad group containing the pilot SKU and ASIN. Mixed-product history acts only as a reason to hold. Run `node --test negative-protection.test.mjs` to check the rule offline.

## Competitor research and exact search tests

Place recent single-competitor reverse-ASIN exports under `owner-campaign/keyword-imports/US-ASIN-YYYY-MM-DD.csv` with Keyword Phrase, Search Volume and Organic Rank columns. The scorecard ranks comparable-kit terms by distinct ranking competitors, best organic rank and estimated volume.

Set `ownerPilot.searchPromotionEnabled` only for a registered campaign authorized for one exact test. The worker requires mature same-SKU results, verified unit economics, current stock and offer evidence, and spend headroom. The candidate needs at least ten mature clicks, three purchases, CPA within the verified ceiling and zero observed spend overlap. The worker tracks the new target independently, verifies Amazon readback and pauses at its reported spend checkpoint. Source targeting is preserved. An expired campaign can surface qualified searches for a future test. Run `node --test search-promotion.test.mjs` for simulated creation, deduplication, stopping and discovery.
