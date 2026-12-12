# BF6 页面打包脚本
#
# 作用：把 index.html 复制到 dist/，并把 API_BASE 替换成你要部署的 Worker 地址，
# 这样源文件不用每次手改，也不会把环境地址的改动混进 git diff。
#
# 用法：
#   .\build.ps1 -WorkerUrl https://your-worker.workers.dev
#   .\build.ps1 -WorkerUrl https://your-worker.workers.dev -Zip
#   .\build.ps1                  # 沿用 index.html 里当前的 API_BASE
#   .\build.ps1 -Verify          # 额外请求一次 /api/history 看地址是否可达
#
# 输出：dist/index.html（-Zip 时额外生成 bf6-pages.zip，可直接拖给 Cloudflare Pages）

[CmdletBinding()]
param(
    [string]$WorkerUrl = $env:BF6_WORKER_URL,
    [string]$OutDir = "dist",
    [switch]$Zip,
    [switch]$Verify,
    [switch]$SkipBlockCheck
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$sourceHtml = Join-Path $root "index.html"
$sourceWorker = Join-Path $root "worker.js"

if (-not (Test-Path -LiteralPath $sourceHtml)) {
    throw "找不到 index.html：$sourceHtml"
}

$html = Get-Content -LiteralPath $sourceHtml -Raw -Encoding UTF8
$apiPattern = "const API_BASE = '([^']*)';"
$apiMatches = [regex]::Matches($html, $apiPattern)

if ($apiMatches.Count -ne 1) {
    throw "index.html 里应当恰好有一处 const API_BASE = '...';，实际找到 $($apiMatches.Count) 处"
}

# 没传地址时沿用源文件里的地址，等于“原样打包”。
if ([string]::IsNullOrWhiteSpace($WorkerUrl)) {
    $WorkerUrl = $apiMatches[0].Groups[1].Value.Trim()
    Write-Host "未指定 WorkerUrl，沿用 index.html：$WorkerUrl" -ForegroundColor DarkGray
}

$WorkerUrl = $WorkerUrl.Trim()
$uri = $null

if (-not [System.Uri]::TryCreate($WorkerUrl, [System.UriKind]::Absolute, [ref]$uri)) {
    throw "Worker 地址不是合法 URL：$WorkerUrl"
}

if ($uri.Scheme -ne "https") {
    Write-Warning "Worker 地址不是 https，页面在 HTTPS 下会因混合内容被浏览器拦截：$WorkerUrl"
}

$WorkerUrl = $WorkerUrl.TrimEnd("/")

if ($WorkerUrl -ne $uri.ToString().TrimEnd("/")) {
    Write-Host "已去掉末尾多余的 /：$WorkerUrl" -ForegroundColor DarkGray
}

# 两个文件里的 EA CRYPTO 区块必须逐字一致，否则页面和 Worker 会互相解不开。
function Get-CryptoBlock([string]$text, [string]$label) {
    $begin = "// ===== EA CRYPTO BEGIN"
    $end = "// ===== EA CRYPTO END ====="
    $i = $text.IndexOf($begin)
    $j = $text.IndexOf($end)

    if ($i -lt 0 -or $j -lt 0 -or $j -lt $i) {
        throw "$label 里找不到 EA CRYPTO 区块标记"
    }

    return $text.Substring($i, $j - $i + $end.Length)
}

if (-not $SkipBlockCheck) {
    if (-not (Test-Path -LiteralPath $sourceWorker)) {
        throw "找不到 worker.js：$sourceWorker"
    }

    $workerText = Get-Content -LiteralPath $sourceWorker -Raw -Encoding UTF8
    $htmlBlock = Get-CryptoBlock $html "index.html"
    $workerBlock = Get-CryptoBlock $workerText "worker.js"

    if ($htmlBlock -ne $workerBlock) {
        throw "index.html 与 worker.js 的 EA CRYPTO 区块不一致，请先同步两处再打包"
    }

    Write-Host "加密区块：一致（$($htmlBlock.Length) 字符）" -ForegroundColor DarkGray
}

# 字面替换，避免 URL 里的 $ 等字符被当成正则替换语法。
$newHtml = $html.Replace($apiMatches[0].Value, "const API_BASE = '$WorkerUrl';")

$outPath = Join-Path $root $OutDir
New-Item -ItemType Directory -Force -Path $outPath | Out-Null
$target = Join-Path $outPath "index.html"

# 写 UTF-8 无 BOM，避免页面顶部多出不可见字符。
[System.IO.File]::WriteAllText($target, $newHtml, (New-Object System.Text.UTF8Encoding($false)))

$sizeKb = [math]::Round((Get-Item -LiteralPath $target).Length / 1KB, 1)

Write-Host ""
Write-Host "Worker 地址：$WorkerUrl" -ForegroundColor Green
Write-Host "输出文件  ：$target（$sizeKb KB）" -ForegroundColor Green

if ($Zip) {
    $zipPath = Join-Path $root "bf6-pages.zip"

    if (Test-Path -LiteralPath $zipPath) {
        Remove-Item -LiteralPath $zipPath -Force
    }

    Compress-Archive -LiteralPath $target -DestinationPath $zipPath -CompressionLevel Optimal
    $zipKb = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1KB, 1)
    Write-Host "压缩包    ：$zipPath（$zipKb KB，仅含 index.html）" -ForegroundColor Green
}

if ($Verify) {
    $probe = "$WorkerUrl/api/history"

    try {
        $response = Invoke-WebRequest -Uri $probe -UseBasicParsing -TimeoutSec 15
        Write-Host "连通性    ：HTTP $($response.StatusCode)（$probe）" -ForegroundColor Green
    } catch {
        Write-Warning "连通性检查失败（$probe）：$($_.Exception.Message)"
    }
}

Write-Host ""
Write-Host "下一步：把 dist\index.html（或 bf6-pages.zip）上传到 Cloudflare Pages；" -ForegroundColor DarkGray
Write-Host "        worker.js 仍然粘贴到 Worker 后台，不要上传到 Pages。" -ForegroundColor DarkGray
