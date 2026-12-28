# Amazon Ads campaign bot

Source snapshot of the campaign manager, Amazon reporting adapters, profit monitor, keyword research and trials, and offline bid planner.

Run the offline planner tests with Node.js 24:

    node --test automation-engine.test.mjs

The live job requires local configuration, SKU economics, an approved campaign registry, Amazon credentials and reporting inputs. The sanitized adapters expect a private per-SKU Royalty rate column and an expectedAccountName setting for the offline planner. Scheduling and deployment remain local.

## Product-page review

`ProductTargetReview.ps1` contains the read-only screening logic shared by the daily email and workbook. Dot-source it in PowerShell and call `Get-ProductTargetReview $comparison $pilotSettings $knownAsins`. It returns up to five eligible ASIN searches ranked by mature cost per purchase. Supply the CPA target and owned ASINs locally. The private reporting job handles delivery.

## Search protection

Set `ownerPilot.protectedBrandTerms` in private configuration to the brand and its common spellings. Off-product negative exact suggestions skip branded queries, normalized queries with a promoted pilot purchase, and historical converting queries mapped to an ad group containing the pilot SKU and ASIN. Mixed-product history acts only as a reason to hold. Run `node --test negative-protection.test.mjs` to check the rule offline.
