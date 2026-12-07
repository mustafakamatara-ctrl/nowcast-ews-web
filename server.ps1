param(
    [int]$Port = 8765,
    [string]$Root = $PSScriptRoot
)

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$dataDir = Join-Path $Root "data"
if (-not (Test-Path -LiteralPath $dataDir)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
}
$alertsLogFile = Join-Path $dataDir "alerts_log.json"
if (-not (Test-Path -LiteralPath $alertsLogFile)) {
    "[]" | Set-Content -LiteralPath $alertsLogFile -Encoding UTF8
}

$mimeTypes = @{
    ".html" = "text/html; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".js"   = "application/javascript; charset=utf-8"
    ".json" = "application/json; charset=utf-8"
    ".svg"  = "image/svg+xml"
    ".png"  = "image/png"
    ".ico"  = "image/x-icon"
}

$startTime = Get-Date
$weatherCache = @{}
$regionalCache = @{}
$areasCache = @{}
$hotspotsCache = @{ data = $null; fetchedAt = [DateTime]::MinValue }
$radarMetaCache = @{ data = $null; fetchedAt = [DateTime]::MinValue }
$tileCache = @{}
$emptyPngBytes = [Convert]::FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=")

function Parse-QueryString([string]$query) {
    $map = @{}
    if ([string]::IsNullOrWhiteSpace($query)) { return $map }
    $q = $query.TrimStart('?')
    foreach ($pair in ($q -split '&')) {
        if ([string]::IsNullOrWhiteSpace($pair)) { continue }
        $kv = $pair -split '=', 2
        $k = [System.Uri]::UnescapeDataString(($kv[0] -replace '\+', ' '))
        $v = if ($kv.Count -gt 1) { [System.Uri]::UnescapeDataString(($kv[1] -replace '\+', ' ')) } else { "" }
        $map[$k] = $v
    }
    return $map
}

function Send-Json($response, $obj, [int]$status = 200) {
    $json = $obj | ConvertTo-Json -Depth 8 -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $response.StatusCode = $status
    $response.ContentType = "application/json; charset=utf-8"
    $response.AddHeader("Cache-Control", "no-store")
    $response.ContentLength64 = $bytes.Length
    $response.OutputStream.Write($bytes, 0, $bytes.Length)
}

function Send-Bytes($response, [byte[]]$bytes, [string]$contentType, [string]$cacheControl = "public, max-age=120") {
    $response.StatusCode = 200
    $response.ContentType = $contentType
    $response.AddHeader("Cache-Control", $cacheControl)
    $response.ContentLength64 = $bytes.Length
    $response.OutputStream.Write($bytes, 0, $bytes.Length)
}

function Get-WmoSummary([int]$code) {
    switch ($code) {
        0  { return @{ label = "Clear Sky"; kind = "clear" } }
        1  { return @{ label = "Mainly Clear"; kind = "clear" } }
        2  { return @{ label = "Partly Cloudy"; kind = "cloudy" } }
        3  { return @{ label = "Overcast"; kind = "cloudy" } }
        45 { return @{ label = "Fog"; kind = "fog" } }
        48 { return @{ label = "Depositing Rime Fog"; kind = "fog" } }
        51 { return @{ label = "Light Drizzle"; kind = "rain" } }
        53 { return @{ label = "Moderate Drizzle"; kind = "rain" } }
        55 { return @{ label = "Dense Drizzle"; kind = "rain" } }
        61 { return @{ label = "Slight Rain"; kind = "rain" } }
        63 { return @{ label = "Moderate Rain"; kind = "rain" } }
        65 { return @{ label = "Heavy Rain"; kind = "storm" } }
        71 { return @{ label = "Slight Snow"; kind = "cloudy" } }
        73 { return @{ label = "Moderate Snow"; kind = "cloudy" } }
        75 { return @{ label = "Heavy Snow"; kind = "storm" } }
        80 { return @{ label = "Slight Rain Showers"; kind = "rain" } }
        81 { return @{ label = "Moderate Rain Showers"; kind = "rain" } }
        82 { return @{ label = "Violent Rain Showers"; kind = "storm" } }
        95 { return @{ label = "Thunderstorm"; kind = "thunder" } }
        96 { return @{ label = "Thunderstorm w/ Hail"; kind = "thunder" } }
        99 { return @{ label = "Severe Thunderstorm w/ Hail"; kind = "thunder" } }
        default { return @{ label = "Variable Conditions"; kind = "cloudy" } }
    }
}

$listener = New-Object System.Net.HttpListener
$prefix = "http://localhost:$Port/"
$listener.Prefixes.Add($prefix)
$listener.Start()
Write-Host "Nowcast EWS Backend + Web Server listening at $prefix (root: $Root)"

try {
    while ($listener.IsListening) {
        $context = $listener.GetContext()
        $request = $context.Request
        $response = $context.Response
        try {
            $path = $request.Url.AbsolutePath
            $query = Parse-QueryString $request.Url.Query

            # ---- API: Health ----
            if ($path -eq "/api/health") {
                $uptimeSec = [int]((Get-Date) - $startTime).TotalSeconds
                Send-Json $response @{
                    status = "ok"
                    service = "Nowcast EWS Backend"
                    uptimeSeconds = $uptimeSec
                    cachedLocations = $weatherCache.Count
                    cachedTiles = $tileCache.Count
                    timestamp = (Get-Date).ToString("o")
                }
                continue
            }

            # ---- API: Geocode City or Area Worldwide (Open-Meteo + Nominatim) ----
            if ($path -eq "/api/geocode") {
                $q = if ($query["q"]) { ([string]$query["q"]).Trim() } else { "" }
                if ([string]::IsNullOrWhiteSpace($q)) {
                    Send-Json $response @{ results = @() }
                    continue
                }
                if ($q -match '^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$') {
                    $cLat = [double]$Matches[1]
                    $cLon = [double]$Matches[2]
                    if ($cLat -ge -85 -and $cLat -le 85 -and $cLon -ge -180 -and $cLon -le 180) {
                        Send-Json $response @{ results = @(@{ name = "$($cLat.ToString('F2')), $($cLon.ToString('F2'))"; admin1 = "Coordinates"; country = "Earth"; lat = $cLat; lon = $cLon }) }
                        continue
                    }
                }
                $items = @()
                $seen = @{}
                try {
                    $uri = "https://geocoding-api.open-meteo.com/v1/search?name=" + [System.Uri]::EscapeDataString($q) + "&count=6&language=en&format=json"
                    $res = Invoke-RestMethod -Uri $uri -TimeoutSec 6
                    if ($res.results) {
                        foreach ($r in $res.results) {
                            $la = [double]$r.latitude
                            $lo = [double]$r.longitude
                            $key = "{0:F2},{1:F2}" -f $la, $lo
                            if (-not $seen.ContainsKey($key)) {
                                $seen[$key] = $true
                                $items += @{
                                    name = $r.name
                                    admin1 = $r.admin1
                                    country = $r.country
                                    lat = $la
                                    lon = $lo
                                }
                            }
                        }
                    }
                } catch {}

                if ($items.Count -lt 3 -or $q -match '[\s,]') {
                    try {
                        $nomUri = "https://nominatim.openstreetmap.org/search?q=" + [System.Uri]::EscapeDataString($q) + "&format=jsonv2&addressdetails=1&accept-language=en&limit=6"
                        $nomList = Invoke-RestMethod -Uri $nomUri -Headers @{ "User-Agent" = "NowcastEWS/1.0" } -TimeoutSec 5
                        foreach ($n in $nomList) {
                            $la = [double]$n.lat
                            $lo = [double]$n.lon
                            $key = "{0:F2},{1:F2}" -f $la, $lo
                            if ($seen.ContainsKey($key)) { continue }
                            $seen[$key] = $true
                            $a = $n.address
                            $shortName = if ($n.name) { $n.name } elseif ($a.suburb) { $a.suburb } elseif ($a.city) { $a.city } elseif ($a.town) { $a.town } elseif ($a.village) { $a.village } else { ($n.display_name -split ',')[0].Trim() }
                            $admin1 = if ($a.city -and $a.city -ne $shortName) { $a.city } elseif ($a.state_district) { $a.state_district } elseif ($a.state) { $a.state } else { "" }
                            $country = if ($a.country) { $a.country } else { "" }
                            $items += @{
                                name = $shortName
                                admin1 = $admin1
                                country = $country
                                lat = $la
                                lon = $lo
                            }
                        }
                    } catch {}
                }
                Send-Json $response @{ results = $items }
                continue
            }

            # ---- API: Real Local Areas / Neighborhoods around Any Coordinate ----
            if ($path -eq "/api/areas") {
                $lat = if ($query["lat"]) { [double]$query["lat"] } else { 16.8302 }
                $lon = if ($query["lon"]) { [double]$query["lon"] } else { 75.7100 }
                $city = if ($query["city"]) { [string]$query["city"] } else { "" }
                if ([Math]::Sqrt([Math]::Pow($lat - 16.8302, 2) + [Math]::Pow($lon - 75.7100, 2)) -lt 0.25 -and $city.ToLowerInvariant().Contains("vijayapur")) {
                    Send-Json $response @{ mode = "vijayapur"; areas = @() }
                    continue
                }
                $cacheKey = "{0:F2},{1:F2}" -f $lat, $lon
                if ($areasCache.ContainsKey($cacheKey)) {
                    Send-Json $response $areasCache[$cacheKey]
                    continue
                }
                $latStr = $lat.ToString("F4", [System.Globalization.CultureInfo]::InvariantCulture)
                $lonStr = $lon.ToString("F4", [System.Globalization.CultureInfo]::InvariantCulture)
                $areas = @()
                try {
                    $ovQ = "[out:json][timeout:3];node[`"place`"~`"suburb|neighbourhood|quarter|district|town|village|locality`"](around:28000,$latStr,$lonStr);out 96;"
                    $ovUri = "https://overpass-api.de/api/interpreter?data=" + [System.Uri]::EscapeDataString($ovQ)
                    $ov = Invoke-RestMethod -Uri $ovUri -Headers @{ "User-Agent" = "NowcastEWS/1.0" } -TimeoutSec 4
                    $seenNames = @{}
                    if ($ov.elements) {
                        foreach ($el in $ov.elements) {
                            $nm = if ($el.tags.'name:en') { $el.tags.'name:en' } else { $el.tags.name }
                            if ([string]::IsNullOrWhiteSpace($nm) -or $seenNames.ContainsKey($nm)) { continue }
                            $seenNames[$nm] = $true
                            $areas += @{ name = [string]$nm; lat = [double]$el.lat; lon = [double]$el.lon }
                        }
                    }
                } catch {}
                $resObj = @{ mode = "global"; areas = $areas }
                $areasCache[$cacheKey] = $resObj
                Send-Json $response $resObj
                continue
            }

            # ---- API: Reverse Geocode (Lat/Lon -> Place Name) ----
            if ($path -eq "/api/reverse") {
                $lat = if ($query["lat"]) { [double]$query["lat"] } else { 16.8302 }
                $lon = if ($query["lon"]) { [double]$query["lon"] } else { 75.7100 }
                $latStr = $lat.ToString("F4", [System.Globalization.CultureInfo]::InvariantCulture)
                $lonStr = $lon.ToString("F4", [System.Globalization.CultureInfo]::InvariantCulture)
                $label = "$latStr, $lonStr"
                try {
                    $nomUri = "https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=$latStr&lon=$lonStr&zoom=10"
                    $nom = Invoke-RestMethod -Uri $nomUri -Headers @{ "User-Agent" = "NowcastEWS/1.0" } -TimeoutSec 3
                    if ($nom -and $nom.address) {
                        $a = $nom.address
                        $place = if ($a.city) { $a.city } elseif ($a.town) { $a.town } elseif ($a.village) { $a.village } elseif ($a.state_district) { $a.state_district } elseif ($a.state) { $a.state } else { $a.country }
                        if ($place) {
                            $label = if ($a.country -and $place -ne $a.country) { "$place, $($a.country)" } else { $place }
                        }
                    } elseif ($nom -and $nom.name) {
                        $label = $nom.name
                    }
                } catch {}
                Send-Json $response @{ name = $label; lat = $lat; lon = $lon }
                continue
            }

            # ---- API: Global Weather Hotspots (Single Batch Request) ----
            if ($path -eq "/api/weather/global-hotspots") {
                $now = Get-Date
                if ($null -eq $hotspotsCache.data -or (($now - $hotspotsCache.fetchedAt).TotalSeconds -ge 180)) {
                    $cities = @(
                        @{ name = "Vijayapur"; lat = 16.8302; lon = 75.7100 },
                        @{ name = "Mumbai"; lat = 19.0760; lon = 72.8777 },
                        @{ name = "Bengaluru"; lat = 12.9716; lon = 77.5946 },
                        @{ name = "London"; lat = 51.5072; lon = -0.1276 },
                        @{ name = "Miami"; lat = 25.7617; lon = -80.1918 },
                        @{ name = "New York"; lat = 40.7128; lon = -74.0060 },
                        @{ name = "Seattle"; lat = 47.6062; lon = -122.3321 },
                        @{ name = "Tokyo"; lat = 35.6762; lon = 139.6503 },
                        @{ name = "Singapore"; lat = 1.3521; lon = 103.8198 },
                        @{ name = "Sydney"; lat = -33.8688; lon = 151.2093 },
                        @{ name = "Sao Paulo"; lat = -23.5505; lon = -46.6333 },
                        @{ name = "Cairo"; lat = 30.0444; lon = 31.2357 }
                    )
                    $lats = ($cities | ForEach-Object { $_.lat.ToString([System.Globalization.CultureInfo]::InvariantCulture) }) -join ","
                    $lons = ($cities | ForEach-Object { $_.lon.ToString([System.Globalization.CultureInfo]::InvariantCulture) }) -join ","
                    $url = "https://api.open-meteo.com/v1/forecast?latitude=$lats&longitude=$lons&current=temperature_2m,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,cloud_cover&forecast_days=1"
                    $omList = Invoke-RestMethod -Uri $url -TimeoutSec 10
                    $out = @()
                    for ($i = 0; $i -lt $cities.Count; $i++) {
                        $c = $cities[$i]
                        $cur = $omList[$i].current
                        $wmo = Get-WmoSummary ([int]$cur.weather_code)
                        $out += @{
                            name = $c.name
                            lat = $c.lat
                            lon = $c.lon
                            tempC = [double]$cur.temperature_2m
                            precipMm = [double]$cur.precipitation
                            windKmh = [double]$cur.wind_speed_10m
                            gustsKmh = [double]$cur.wind_gusts_10m
                            cloudCover = [double]$cur.cloud_cover
                            weatherCode = [int]$cur.weather_code
                            weatherLabel = $wmo.label
                            weatherKind = $wmo.kind
                        }
                    }
                    $hotspotsCache.data = @{ hotspots = $out; fetchedAt = $now.ToString("o") }
                    $hotspotsCache.fetchedAt = $now
                }
                Send-Json $response $hotspotsCache.data
                continue
            }

            # ---- API: Live Weather Report (Open-Meteo) ----
            if ($path -eq "/api/weather/live") {
                $lat = if ($query["lat"]) { [double]$query["lat"] } else { 16.8302 }
                $lon = if ($query["lon"]) { [double]$query["lon"] } else { 75.7100 }
                $city = if ($query["city"]) { $query["city"] } else { "Vijayapur" }
                $cacheKey = "{0:F3},{1:F3}" -f $lat, $lon
                $now = Get-Date

                if ($weatherCache.ContainsKey($cacheKey) -and (($now - $weatherCache[$cacheKey].fetchedAt).TotalSeconds -lt 120)) {
                    $payload = $weatherCache[$cacheKey].data
                    $payload.city = $city
                    $payload.cached = $true
                    Send-Json $response $payload
                    continue
                }

                $latStr = $lat.ToString([System.Globalization.CultureInfo]::InvariantCulture)
                $lonStr = $lon.ToString([System.Globalization.CultureInfo]::InvariantCulture)
                $url = "https://api.open-meteo.com/v1/forecast?latitude=$latStr&longitude=$lonStr&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,rain,showers,weather_code,cloud_cover,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m&hourly=temperature_2m,precipitation_probability,precipitation,cape,wind_speed_10m,wind_direction_10m,weather_code&timezone=auto&forecast_days=2"
                $om = Invoke-RestMethod -Uri $url -TimeoutSec 10

                $cur = $om.current
                $wmo = Get-WmoSummary ([int]$cur.weather_code)

                # Extract next 12 hourly steps starting from current hour
                $hourlyOut = @()
                $curTimeStr = [string]$cur.time
                $startIdx = 0
                if ($om.hourly -and $om.hourly.time) {
                    for ($i = 0; $i -lt $om.hourly.time.Count; $i++) {
                        if ($om.hourly.time[$i] -ge $curTimeStr.Substring(0, 13)) {
                            $startIdx = $i
                            break
                        }
                    }
                    $endIdx = [Math]::Min($om.hourly.time.Count - 1, $startIdx + 11)
                    for ($i = $startIdx; $i -le $endIdx; $i++) {
                        $hourlyOut += @{
                            time = $om.hourly.time[$i]
                            tempC = $om.hourly.temperature_2m[$i]
                            precipMm = $om.hourly.precipitation[$i]
                            precipProb = $om.hourly.precipitation_probability[$i]
                            cape = $om.hourly.cape[$i]
                            windKmh = $om.hourly.wind_speed_10m[$i]
                            windDir = $om.hourly.wind_direction_10m[$i]
                            weatherCode = $om.hourly.weather_code[$i]
                        }
                    }
                }

                $curCape = if ($hourlyOut.Count -gt 0 -and $null -ne $hourlyOut[0].cape) { [double]$hourlyOut[0].cape } else { 350.0 }

                $payload = @{
                    source = "Open-Meteo Live API"
                    cached = $false
                    city = $city
                    latitude = $lat
                    longitude = $lon
                    timezone = $om.timezone
                    fetchedAt = $now.ToString("o")
                    current = @{
                        time = $cur.time
                        tempC = [double]$cur.temperature_2m
                        feelsLikeC = [double]$cur.apparent_temperature
                        humidity = [double]$cur.relative_humidity_2m
                        precipitationMm = [double]$cur.precipitation
                        rainMm = [double]$cur.rain
                        showersMm = [double]$cur.showers
                        cloudCover = [double]$cur.cloud_cover
                        pressureHpa = [double]$cur.surface_pressure
                        windSpeedKmh = [double]$cur.wind_speed_10m
                        windDirDeg = [double]$cur.wind_direction_10m
                        windGustsKmh = [double]$cur.wind_gusts_10m
                        weatherCode = [int]$cur.weather_code
                        weatherLabel = $wmo.label
                        weatherKind = $wmo.kind
                        cape = $curCape
                        isDay = [int]$cur.is_day
                    }
                    hourly = $hourlyOut
                }

                $weatherCache[$cacheKey] = @{ data = $payload; fetchedAt = $now }
                Send-Json $response $payload
                continue
            }

            # ---- API: RainViewer Radar Metadata ----
            if ($path -eq "/api/radar/meta") {
                $now = Get-Date
                if ($null -eq $radarMetaCache.data -or (($now - $radarMetaCache.fetchedAt).TotalSeconds -ge 120)) {
                    try {
                        $rv = Invoke-RestMethod -Uri "https://api.rainviewer.com/public/weather-maps.json" -TimeoutSec 8
                        $frames = @()
                        if ($rv.radar -and $rv.radar.past) {
                            foreach ($f in $rv.radar.past) {
                                $frames += @{ time = [long]$f.time; path = [string]$f.path }
                            }
                        }
                        $radarMetaCache.data = @{
                            host = $rv.host
                            generated = $rv.generated
                            frames = $frames
                        }
                        $radarMetaCache.fetchedAt = $now
                    } catch {
                        if ($null -eq $radarMetaCache.data) {
                            $radarMetaCache.data = @{ host = ""; generated = 0; frames = @() }
                        }
                    }
                }
                Send-Json $response $radarMetaCache.data
                continue
            }

            # ---- API: Live Regional 5x5 Weather Grid (Open-Meteo Multi-Point) ----
            if ($path -eq "/api/radar/regional") {
                $lat = if ($query["lat"]) { [double]$query["lat"] } else { 16.8302 }
                $lon = if ($query["lon"]) { [double]$query["lon"] } else { 75.7100 }
                $cacheKey = "{0:F2},{1:F2}" -f $lat, $lon
                $now = Get-Date

                if ($regionalCache.ContainsKey($cacheKey) -and (($now - $regionalCache[$cacheKey].fetchedAt).TotalSeconds -lt 180)) {
                    Send-Json $response $regionalCache[$cacheKey].data
                    continue
                }

                $lats = @()
                $lons = @()
                $offsets = @(-2.0, -1.0, 0.0, 1.0, 2.0)
                foreach ($dLat in $offsets) {
                    foreach ($dLon in $offsets) {
                        $la = [Math]::Max(-85, [Math]::Min(85, $lat + $dLat))
                        $lo = $lon + $dLon
                        if ($lo -gt 180) { $lo -= 360 }
                        if ($lo -lt -180) { $lo += 360 }
                        $lats += $la.ToString("F3", [System.Globalization.CultureInfo]::InvariantCulture)
                        $lons += $lo.ToString("F3", [System.Globalization.CultureInfo]::InvariantCulture)
                    }
                }
                $latParam = $lats -join ","
                $lonParam = $lons -join ","
                $url = "https://api.open-meteo.com/v1/forecast?latitude=$latParam&longitude=$lonParam&current=precipitation,cloud_cover,wind_speed_10m,wind_direction_10m&forecast_days=1"
                $omGrid = Invoke-RestMethod -Uri $url -TimeoutSec 10
                $points = @()
                foreach ($item in $omGrid) {
                    $points += @{
                        lat = [double]$item.latitude
                        lon = [double]$item.longitude
                        precipMm = [double]$item.current.precipitation
                        cloudCover = [double]$item.current.cloud_cover
                        windSpeedKmh = [double]$item.current.wind_speed_10m
                        windDirDeg = [double]$item.current.wind_direction_10m
                    }
                }
                $regPayload = @{
                    centerLat = $lat
                    centerLon = $lon
                    points = $points
                    fetchedAt = $now.ToString("o")
                }
                $regionalCache[$cacheKey] = @{ data = $regPayload; fetchedAt = $now }
                Send-Json $response $regPayload
                continue
            }

            # ---- API: Tile Proxy (ESRI Satellite, Carto @2x Labels/Basemap, RainViewer 512px) ----
            if ($path -eq "/api/radar/tile") {
                $src = $query["source"]
                $z = [int]$query["z"]
                $x = [int]$query["x"]
                $y = [int]$query["y"]
                $rvPath = $query["path"]
                $contentType = "image/png"

                if ($src -eq "satellite") {
                    $tileUrl = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/$z/$y/$x"
                    $contentType = "image/jpeg"
                } elseif ($src -eq "labels") {
                    $tileUrl = "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/$z/$y/$x"
                } elseif ($src -eq "basemap") {
                    $tileUrl = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/$z/$y/$x"
                    $contentType = "image/jpeg"
                } elseif ($src -eq "rainviewer" -and $rvPath -match '^/v2/radar/[a-zA-Z0-9_-]+$') {
                    $tileUrl = "https://tilecache.rainviewer.com$rvPath/512/$z/$x/$y/4/1_1.png"
                } else {
                    $response.StatusCode = 400
                    $response.Close()
                    continue
                }

                if ($tileCache.ContainsKey($tileUrl)) {
                    $cached = $tileCache[$tileUrl]
                    Send-Bytes $response $cached.bytes $cached.ctype
                    continue
                }

                try {
                    $wc = New-Object System.Net.WebClient
                    $wc.Headers.Add("User-Agent", "NowcastEWS/1.0")
                    $bytes = $wc.DownloadData($tileUrl)
                    if ($tileCache.Count -gt 500) { $tileCache.Clear() }
                    $tileCache[$tileUrl] = @{ bytes = $bytes; ctype = $contentType }
                    Send-Bytes $response $bytes $contentType
                } catch {
                    if ($src -eq "rainviewer") {
                        Send-Bytes $response $emptyPngBytes "image/png" "no-store"
                    } else {
                        $response.StatusCode = 502
                        $response.Close()
                    }
                }
                continue
            }

            # ---- API: Persistent Alert Dispatch Log ----
            if ($path -eq "/api/alerts/log") {
                if ($request.HttpMethod -eq "GET") {
                    $raw = Get-Content -LiteralPath $alertsLogFile -Raw -Encoding UTF8
                    if ([string]::IsNullOrWhiteSpace($raw)) { $raw = "[]" }
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($raw)
                    Send-Bytes $response $bytes "application/json; charset=utf-8" "no-store"
                    continue
                }
                if ($request.HttpMethod -eq "POST") {
                    $sr = New-Object System.IO.StreamReader($request.InputStream, [System.Text.Encoding]::UTF8)
                    $body = $sr.ReadToEnd()
                    $sr.Close()
                    $entry = $body | ConvertFrom-Json
                    $existingRaw = Get-Content -LiteralPath $alertsLogFile -Raw -Encoding UTF8
                    $list = @()
                    if (-not [string]::IsNullOrWhiteSpace($existingRaw)) {
                        $parsed = $existingRaw | ConvertFrom-Json
                        if ($parsed -is [System.Array]) { $list = @($parsed) }
                        elseif ($null -ne $parsed) { $list = @($parsed) }
                    }
                    $newItem = [PSCustomObject]@{
                        id = [guid]::NewGuid().ToString().Substring(0, 8)
                        timestamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
                        city = $entry.city
                        ward = $entry.ward
                        wardName = $entry.wardName
                        level = $entry.level
                        riskPct = $entry.riskPct
                        confidencePct = $entry.confidencePct
                        peakDbz = $entry.peakDbz
                        mode = $entry.mode
                    }
                    $updated = @($newItem) + $list
                    if ($updated.Count -gt 25) { $updated = $updated[0..24] }
                    $jsonOut = ConvertTo-Json -InputObject $updated -Depth 5
                    Set-Content -LiteralPath $alertsLogFile -Value $jsonOut -Encoding UTF8
                    Send-Json $response @{ saved = $true; item = $newItem; total = $updated.Count } 201
                    continue
                }
            }

            # ---- Static File Serving ----
            $relPath = $path.TrimStart('/')
            if ([string]::IsNullOrWhiteSpace($relPath)) { $relPath = "index.html" }
            $safePath = $relPath -replace '/', '\'
            $fullPath = [System.IO.Path]::GetFullPath((Join-Path $Root $safePath))
            $rootFull = [System.IO.Path]::GetFullPath($Root)

            if (-not $fullPath.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                $response.StatusCode = 403
                $response.Close()
                continue
            }

            if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
                $response.StatusCode = 404
                $bytes = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found")
                $response.OutputStream.Write($bytes, 0, $bytes.Length)
                $response.Close()
                continue
            }

            $ext = [System.IO.Path]::GetExtension($fullPath).ToLowerInvariant()
            $mime = if ($mimeTypes.ContainsKey($ext)) { $mimeTypes[$ext] } else { "application/octet-stream" }
            $bytes = [System.IO.File]::ReadAllBytes($fullPath)
            Send-Bytes $response $bytes $mime "no-store"
        } catch {
            try {
                Send-Json $response @{ error = $_.Exception.Message } 500
            } catch {}
        } finally {
            try { $response.Close() } catch {}
        }
    }
} finally {
    $listener.Stop()
    $listener.Close()
}
