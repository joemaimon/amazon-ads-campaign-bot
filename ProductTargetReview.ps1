function Format-ReviewMoney($Value) {
    if ($null -eq $Value) { return 'pending' }
    ([decimal]$Value).ToString('C2', [Globalization.CultureInfo]::GetCultureInfo('en-US'))
}

function Get-ProductTargetReview($Comparison, $PilotSettings, $KnownAsins) {
    $heading = 'Product pages to review'
    $source = 'Owner pilot / shopper searches'
    if ($null -eq $Comparison.rows) {
        ,@($heading, 'Waiting for the pilot shopper-search report.', $Comparison.rowsIssue, $source)
        return
    }
    $candidates = foreach ($term in $Comparison.rows) {
        $asin = ([string]$term.term).Trim().ToUpperInvariant()
        if ($asin -notmatch '^B0[A-Z0-9]{8}$' -or $asin -in $KnownAsins) { continue }
        if ($term.matureOrders -lt 2 -or $term.matureClicks -ne $term.clicks -or
            $term.clicks -le 0 -or $null -eq $term.spend -or $term.spend -le 0) { continue }
        $cpa = $term.spend / $term.matureOrders
        if ($cpa -le $PilotSettings.workingTargetCPA) {
            [pscustomobject]@{ Asin = $asin; CPA = $cpa; Evidence = $term }
        }
    }
    if (-not $candidates) {
        ,@($heading, "No qualifying ASIN searches through $($Comparison.through).", 'Screen requires two mature same-SKU purchases, fully mature clicks and cost per purchase within the working target.', $source)
        return
    }
    foreach ($item in ($candidates | Sort-Object CPA, Asin | Select-Object -First 5)) {
        $term = $item.Evidence
        $finding = "$($item.Asin) on $($term.dates -join ', '): $($term.clicks) mature clicks, $($term.matureOrders) same-SKU purchases, $(Format-ReviewMoney $term.spend) spent and $(Format-ReviewMoney $item.CPA) per purchase. Other campaigns spent $(Format-ReviewMoney $term.otherSpend) on the same search dates."
        ,@($heading, $finding, 'Review only. Confirm product ownership, existing targeting and retained contribution before considering a separate product-target test.', $source)
    }
}
