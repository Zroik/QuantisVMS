# Cross-platform verification script for Quantis on Windows/PowerShell
$ErrorActionPreference = "Stop"

Write-Host "===> Running secret scan, i18n, and design-token checks..." -ForegroundColor Cyan
node scripts/scan-secrets.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/check-i18n.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/check-design-tokens.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "===> Running TypeScript workspace verify (typecheck, lint, test) & Python 3.12 suites..." -ForegroundColor Cyan
pnpm verify
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "===> All verification checks PASSED!" -ForegroundColor Green
