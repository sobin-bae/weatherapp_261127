const STORMGLASS_API_KEY = "1ea08b36-e9fc-11f1-9583-0242ac120004-1ea08bb8-e9fc-11f1-9583-0242ac120004";
const STORMGLASS_URL = "https://api.stormglass.io/v2/weather/point";

// 유효한 7개 기상 변수 ('uv' 제외)
const REQUEST_PARAMS = [
  "airTemperature", // 기온 (°C)
  "humidity",       // 습도 (%)
  "precipitation",  // 강수량 (mm)
  "pressure",       // 기압 (hPa)
  "snow",           // 적설량 (m)
  "visibility",     // 가시거리 (km)
  "waveHeight"      // 파도높이 (m)
].join(",");

// 선호 소스 (없으면 응답에 들어온 아무 소스나 사용)
const SOURCE_PRIORITY = ["sg", "noaa", "icon", "smhi", "meto", "meteo", "dwd", "fmi"];

// 쿼터 절약용 localStorage 캐시 (1시간)
const CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Stormglass 소스 배열 또는 객체에서 숫자 값 추출 (소스 이름 제한 없음)
 */
function getMetricValue(series) {
  if (!series) return null;

  // 배열 형태: [{ source: "sg", value: 10.5 }, ...]
  if (Array.isArray(series)) {
    if (series.length === 0) return null;

    for (const src of SOURCE_PRIORITY) {
      const matched = series.find(
        (item) => item && item.source === src && typeof item.value === "number" && !Number.isNaN(item.value)
      );
      if (matched) return matched.value;
    }

    const anyNumber = series.find(
      (item) => item && typeof item.value === "number" && !Number.isNaN(item.value)
    );
    return anyNumber ? anyNumber.value : null;
  }

  // 객체 맵 형태: { sg: 10.5, noaa: 10.2 }
  if (typeof series === "object") {
    for (const src of SOURCE_PRIORITY) {
      if (typeof series[src] === "number" && !Number.isNaN(series[src])) {
        return series[src];
      }
    }
    for (const key of Object.keys(series)) {
      if (typeof series[key] === "number" && !Number.isNaN(series[key])) {
        return series[key];
      }
    }
  }

  return null;
}

/**
 * 특정 시간대에 값이 null일 때, 다른 시간대(hourly)에서 가장 가까운 유효 값 찾기
 */
function resolveMetricWithHourlyFallback(currentHour, normalizedHours, fieldName) {
  if (currentHour && typeof currentHour[fieldName] === "number") {
    return currentHour[fieldName];
  }

  const baseTime = currentHour?.time ? new Date(currentHour.time).getTime() : Date.now();
  let bestVal = null;
  let bestDiff = Infinity;

  for (const item of normalizedHours) {
    const val = item?.[fieldName];
    if (typeof val === "number" && !Number.isNaN(val)) {
      const diff = Math.abs(new Date(item.time).getTime() - baseTime);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestVal = val;
      }
    }
  }

  return bestVal;
}

/**
 * 브라우저 Geolocation API로 실시간 내 위치 조회
 */
function getCurrentLocationCoords() {
  return new Promise((resolve, reject) => {
    if (!("geolocation" in navigator)) {
      reject(new Error("이 브라우저는 위치 정보(Geolocation)를 지원하지 않습니다."));
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        resolve({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: position.coords.accuracy,
          source: "geolocation"
        });
      },
      (error) => {
        reject(new Error(`실시간 위치 조회 실패 (코드 ${error.code}): ${error.message}`));
      },
      {
        enableHighAccuracy: false,
        timeout: 20000,
        maximumAge: 300000
      }
    );
  });
}

async function getCoordsWithFallback() {
  try {
    return await getCurrentLocationCoords();
  } catch (geoError) {
    console.warn(`⚠️ ${geoError.message} -> 대체 좌표(인천)로 진행합니다.`);
    return {
      lat: 37.4563,
      lng: 126.7052,
      accuracy: null,
      source: "fallback-incheon"
    };
  }
}

/**
 * 지역명 검색 -> 위경도 좌표 변환 (모든 지역 검색 후 Stormglass API로 조회)
 */
async function resolveCityCoordsBySearch(query) {
  const trimmed = String(query || "").trim();
  if (!trimmed) return null;

  const geoUrl = new URL("https://geocoding-api.open-meteo.com/v1/search");
  geoUrl.searchParams.set("name", trimmed);
  geoUrl.searchParams.set("count", "1");
  geoUrl.searchParams.set("language", "ko");
  geoUrl.searchParams.set("format", "json");

  const res = await fetch(geoUrl.toString());
  if (!res.ok) {
    throw new Error(`지역 좌표 검색 실패 (HTTP ${res.status})`);
  }
  const data = await res.json();
  const first = Array.isArray(data.results) ? data.results[0] : null;
  if (!first) return null;

  return {
    lat: first.latitude,
    lng: first.longitude,
    label: first.name || trimmed,
    accuracy: null,
    source: "search"
  };
}

function normalizeHourItem(rawHour) {
  return {
    time: rawHour.time,
    airTemperature: getMetricValue(rawHour.airTemperature),
    humidity: getMetricValue(rawHour.humidity),
    precipitation: getMetricValue(rawHour.precipitation),
    pressure: getMetricValue(rawHour.pressure),
    snow: getMetricValue(rawHour.snow),
    visibility: getMetricValue(rawHour.visibility),
    waveHeight: getMetricValue(rawHour.waveHeight)
  };
}

function readCache(cacheKey) {
  try {
    const raw = localStorage.getItem(cacheKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Date.now() - parsed.savedAt > CACHE_TTL_MS) {
      localStorage.removeItem(cacheKey);
      return null;
    }
    return parsed.payload;
  } catch (_) {
    return null;
  }
}

function writeCache(cacheKey, payload) {
  try {
    localStorage.setItem(cacheKey, JSON.stringify({ savedAt: Date.now(), payload }));
  } catch (_) {
    // 스토리지 제한 무시
  }
}

async function fetchAndLogStormglassWeather(forceRefresh = false, overrideCoords = null) {
  try {
    console.log("📍 현재 위치 확인 중...");
    const { lat, lng, accuracy, source, label } = overrideCoords || (await getCoordsWithFallback());
    console.log(
      `📍 위치 확정 (${source}) -> 위도: ${lat}, 경도: ${lng}` +
        (accuracy ? ` (정확도 약 ${Math.round(accuracy)}m)` : "")
    );

    const cacheKey = `stormglass_${lat.toFixed(3)}_${lng.toFixed(3)}`;
    let parsedData = !forceRefresh ? readCache(cacheKey) : null;

    if (parsedData) {
      console.log("💾 캐시된 Stormglass 데이터를 사용합니다 (API 쿼터 절약).");
    } else {
      const now = Date.now();
      const startIso = new Date(now - 3600 * 1000).toISOString();
      const endIso = new Date(now + 10 * 24 * 3600 * 1000).toISOString();

      const url = new URL(STORMGLASS_URL);
      url.searchParams.set("lat", lat);
      url.searchParams.set("lng", lng);
      url.searchParams.set("params", REQUEST_PARAMS);
      url.searchParams.set("start", startIso);
      url.searchParams.set("end", endIso);

      console.log("📡 API 요청 중...");
      const headers = {};
      if (STORMGLASS_API_KEY) {
      headers.Authorization = STORMGLASS_API_KEY;
      }
      const response = await fetch(url.toString(), {
      method: "GET",
      headers
      });

      const rawText = await response.text();
      try {
        parsedData = JSON.parse(rawText);
      } catch (_) {
        parsedData = rawText;
      }

      if (!response.ok) {
        console.error(`❌ Stormglass API 오류 (HTTP ${response.status}):`, parsedData);
        return { errorStatus: response.status, coords: { lat, lng, source, label } };
      }

      writeCache(cacheKey, parsedData);
    }

    if (!parsedData || !Array.isArray(parsedData.hours)) {
      return null;
    }

    const now = Date.now();
    const rawHours = parsedData.hours;
    const normalizedHours = rawHours.map(normalizeHourItem);

    const currentHour =
      normalizedHours.reduce((best, item) => {
        const bestDiff = Math.abs(new Date(best.time).getTime() - now);
        const curDiff = Math.abs(new Date(item.time).getTime() - now);
        return curDiff < bestDiff ? item : best;
      }, normalizedHours[0]) || {};

    const resolvedCurrent = {
      time: currentHour.time || "-",
      airTemperature: resolveMetricWithHourlyFallback(currentHour, normalizedHours, "airTemperature"),
      humidity: resolveMetricWithHourlyFallback(currentHour, normalizedHours, "humidity"),
      precipitation: resolveMetricWithHourlyFallback(currentHour, normalizedHours, "precipitation"),
      pressure: resolveMetricWithHourlyFallback(currentHour, normalizedHours, "pressure"),
      snow: resolveMetricWithHourlyFallback(currentHour, normalizedHours, "snow"),
      visibility: resolveMetricWithHourlyFallback(currentHour, normalizedHours, "visibility"),
      waveHeight: resolveMetricWithHourlyFallback(currentHour, normalizedHours, "waveHeight")
    };

    const summary = {
      위치출처: source,
      위도_lat: lat,
      경도_lng: lng,
      기준시각: resolvedCurrent.time,
      기온_C: resolvedCurrent.airTemperature,
      습도_pct: resolvedCurrent.humidity,
      강수량_mm: resolvedCurrent.precipitation,
      기압_hPa: resolvedCurrent.pressure,
      적설량_m: resolvedCurrent.snow,
      가시거리_km: resolvedCurrent.visibility,
      파도높이_m: resolvedCurrent.waveHeight
    };

    console.group("✅ Stormglass 날씨 데이터 확인");
    console.log("쿼터 정보(meta):", parsedData.meta);
    console.table(summary);
    console.log("시간대별 정규화 데이터(hourly):", normalizedHours);
    console.log("전체 원본 응답(rawData):", parsedData);
    console.groupEnd();

    return {
      coords: { lat, lng, source, label },
      current: resolvedCurrent,
      summary,
      hourly: normalizedHours,
      rawData: parsedData
    };
  } catch (error) {
    console.error("❌ 실행 중 오류:", error.message);
    return null;
  }
}

/* =========================================================
Stormglass 결과를 화면 UI에 연결하는 부분
========================================================= */

let activeCoords = null;

function formatReadableTime(isoString) {
  if (!isoString || isoString === "-") return "-";
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return isoString;

  const hours = dt.getHours();
  const minutes = String(dt.getMinutes()).padStart(2, "0");
  const period = hours < 12 ? "오전" : "오후";
  const displayHour = hours % 12 === 0 ? 12 : hours % 12;
  return `${period} ${displayHour}:${minutes}`;
}

function detectWeatherState(current) {
  const hour = current?.time ? new Date(current.time).getHours() : new Date().getHours();
  const isNight = hour < 6 || hour >= 19;
  const snow = current?.snow ?? 0;
  const precip = current?.precipitation ?? 0;
  const vis = current?.visibility ?? 10;
  const humidity = current?.humidity ?? 0;

  if (snow > 0) return { code: "snow", label: "눈", icon: "❄️" };
  if (precip >= 3) return { code: "rain", label: "비", icon: "🌧️" };
  if (precip > 0 && precip < 3) return { code: "drizzle", label: "이슬비", icon: "🌦️" };
  if (vis > 0 && vis < 2) return { code: "fog", label: "안개", icon: "🌫️" };
  if (humidity >= 85) return { code: "clouds", label: "흐림", icon: "☁️" };
  if (isNight) return { code: "night", label: "맑은 밤", icon: "🌙" };
  return { code: "clear", label: "맑음", icon: "☀️" };
}

function renderWeatherFx(code) {
  const shell = document.getElementById("appShell");
  const fxLayer = document.getElementById("fxLayer");
  if (!shell || !fxLayer) return;

  shell.setAttribute("data-weather", code);
  fxLayer.innerHTML = "";

  if (code === "clear") {
    const glow = document.createElement("div");
    glow.className = "sun-glow";
    const rays = document.createElement("div");
    rays.className = "sun-rays";
    fxLayer.append(glow, rays);
  } else if (code === "night") {
    const moon = document.createElement("div");
    moon.className = "moon-glow";
    fxLayer.appendChild(moon);
    for (let i = 0; i < 24; i++) {
      const star = document.createElement("span");
      star.className = "star";
      const size = 1.5 + Math.random() * 2;
      star.style.width = `${size}px`;
      star.style.height = `${size}px`;
      star.style.top = `${Math.random() * 55}%`;
      star.style.left = `${Math.random() * 100}%`;
      star.style.setProperty("--dur", `${2 + Math.random() * 2.5}s`);
      star.style.setProperty("--delay", `${Math.random() * 2}s`);
      fxLayer.appendChild(star);
    }
  } else if (code === "clouds") {
    ["c1", "c2", "c3"].forEach((cls) => {
      const cloud = document.createElement("div");
      cloud.className = `cloud ${cls}`;
      fxLayer.appendChild(cloud);
    });
  } else if (code === "drizzle" || code === "rain" || code === "thunder") {
    if (code === "thunder") {
      const flash = document.createElement("div");
      flash.className = "lightning-flash";
      const bolt = document.createElement("div");
      bolt.className = "lightning-bolt";
      fxLayer.append(flash, bolt);
    }
    const count = code === "drizzle" ? 20 : 42;
    for (let i = 0; i < count; i++) {
      const drop = document.createElement("span");
      drop.className = "rain-drop";
      drop.style.left = `${Math.random() * 100}%`;
      drop.style.setProperty("--dur", `${0.6 + Math.random() * 0.5}s`);
      drop.style.setProperty("--delay", `${Math.random() * 1.2}s`);
      fxLayer.appendChild(drop);
    }
  } else if (code === "snow") {
    for (let i = 0; i < 28; i++) {
      const flake = document.createElement("span");
      flake.className = "snowflake";
      const sz = 4 + Math.random() * 5;
      flake.style.width = `${sz}px`;
      flake.style.height = `${sz}px`;
      flake.style.left = `${Math.random() * 100}%`;
      flake.style.setProperty("--dur", `${4 + Math.random() * 3}s`);
      flake.style.setProperty("--sway", `${2 + Math.random() * 1.5}s`);
      flake.style.setProperty("--delay", `${Math.random() * 3}s`);
      fxLayer.appendChild(flake);
    }
  } else if (code === "fog") {
    ["f1", "f2", "f3"].forEach((cls) => {
      const fog = document.createElement("div");
      fog.className = `fog-layer ${cls}`;
      fxLayer.appendChild(fog);
    });
  } else if (code === "wind") {
    for (let i = 0; i < 10; i++) {
      const streak = document.createElement("div");
      streak.className = "wind-streak";
      streak.style.width = `${100 + Math.random() * 100}px`;
      streak.style.top = `${10 + i * 8}%`;
      streak.style.setProperty("--dur", `${1.3 + Math.random() * 0.9}s`);
      streak.style.setProperty("--delay", `${Math.random() * 1.5}s`);
      fxLayer.appendChild(streak);
    }
  }
}

function formatMetricDisplay(val, unit, digits = 1) {
  if (typeof val !== "number" || Number.isNaN(val)) return "-";
  return `${Number(val.toFixed(digits))}<span class="metric-unit">${unit}</span>`;
}

function enableHorizontalSwipe(container) {
  if (!container || container.dataset.swipeBound === "true") return;
  container.dataset.swipeBound = "true";

  let isDown = false;
  let startX = 0;
  let startScrollLeft = 0;

  container.addEventListener("mousedown", (e) => {
    isDown = true;
    startX = e.pageX - container.offsetLeft;
    startScrollLeft = container.scrollLeft;
  });

  window.addEventListener("mouseup", () => {
    isDown = false;
  });

  container.addEventListener("mousemove", (e) => {
    if (!isDown) return;
    e.preventDefault();
    const x = e.pageX - container.offsetLeft;
    const walk = (x - startX) * 1.4;
    container.scrollLeft = startScrollLeft - walk;
  });
}

function renderWeatherAppUI(result) {
  if (!result) return;

  if (result.errorStatus) {
    const cityTitle = document.getElementById("cityTitle");
    const weatherLabel = document.getElementById("weatherLabel");
    if (cityTitle && result.coords?.label) {
      cityTitle.textContent = result.coords.label;
    }
    if (weatherLabel) {
      weatherLabel.textContent =
        result.errorStatus === 402
          ? "⚠️ Stormglass 일일 무료 호출 한도(402) 초과"
          : `⚠️ 날씨 조회 오류 (${result.errorStatus})`;
    }
    return;
  }

  if (!result.current) return;

  activeCoords = result.coords;
  const { coords, current, hourly = [] } = result;
  const state = detectWeatherState(current);
  renderWeatherFx(state.code);

  const temps = hourly
    .map((h) => h.airTemperature)
    .filter((t) => typeof t === "number" && !Number.isNaN(t));

  const maxTemp = temps.length ? Math.round(Math.max(...temps)) : null;
  const minTemp = temps.length ? Math.round(Math.min(...temps)) : null;

  const locBadge = document.getElementById("locBadge");
  const cityTitle = document.getElementById("cityTitle");
  const weatherLabel = document.getElementById("weatherLabel");
  const tempMain = document.getElementById("tempMain");
  const tempMax = document.getElementById("tempMax");
  const tempMin = document.getElementById("tempMin");
  const subMeta = document.getElementById("subMeta");

  if (locBadge) {
    locBadge.textContent = "WEATHER";
  }
  if (cityTitle) {
    cityTitle.textContent = coords?.label || (coords?.source === "fallback-incheon" ? "인천" : "내 위치");
  }
  if (weatherLabel) {
    weatherLabel.textContent = `${state.icon} ${state.label}`;
  }
  if (tempMain) {
    tempMain.textContent =
      typeof current.airTemperature === "number" ? `${Math.round(current.airTemperature)}°` : "--°";
  }
  if (tempMax) tempMax.textContent = maxTemp !== null ? maxTemp : "--";
  if (tempMin) tempMin.textContent = minTemp !== null ? minTemp : "--";
  if (subMeta) subMeta.textContent = `기준시각: ${formatReadableTime(current.time)}`;

  const valHumidity = document.getElementById("valHumidity");
  const valPrecip = document.getElementById("valPrecip");
  const valPressure = document.getElementById("valPressure");
  const valSnow = document.getElementById("valSnow");
  const valVisibility = document.getElementById("valVisibility");
  const valWave = document.getElementById("valWave");

  if (valHumidity) valHumidity.innerHTML = formatMetricDisplay(current.humidity, "%", 0);
  if (valPrecip) valPrecip.innerHTML = formatMetricDisplay(current.precipitation, "mm", 1);
  if (valPressure) valPressure.innerHTML = formatMetricDisplay(current.pressure, "hPa", 0);
  if (valSnow) valSnow.innerHTML = formatMetricDisplay(current.snow, "m", 2);
  if (valVisibility) valVisibility.innerHTML = formatMetricDisplay(current.visibility, "km", 1);
  if (valWave) valWave.innerHTML = formatMetricDisplay(current.waveHeight, "m", 1);

  const hourlyScroll = document.getElementById("hourlyScroll");
  if (hourlyScroll) {
    hourlyScroll.innerHTML = "";
    const nowMs = Date.now();
    const upcomingHours = hourly.filter((item) => new Date(item.time).getTime() >= nowMs - 3600 * 1000);
    const listToRender = (upcomingHours.length ? upcomingHours : hourly).slice(0, 24);

    listToRender.forEach((item) => {
      const dt = new Date(item.time);
      const hh = Number.isNaN(dt.getTime()) ? "--" : `${String(dt.getHours()).padStart(2, "0")}시`;
      const row = document.createElement("div");
      row.className = "hourly-item";
      row.innerHTML = `
        <span class="hourly-time">${hh}</span>
        <span class="hourly-icon">${state.icon}</span>
        <span class="hourly-temp">${typeof item.airTemperature === "number" ? `${Math.round(item.airTemperature)}°` : "-"}</span>
      `;
      hourlyScroll.appendChild(row);
    });
    enableHorizontalSwipe(hourlyScroll);
  }

  const dailyList = document.getElementById("dailyList");
  if (dailyList) {
    dailyList.innerHTML = "";
    const dayMap = new Map();
    hourly.forEach((item) => {
      const dt = new Date(item.time);
      if (Number.isNaN(dt.getTime())) return;
      const key = dt.toISOString().slice(0, 10);
      if (!dayMap.has(key)) {
        dayMap.set(key, { dateObj: dt, temps: [] });
      }
      if (typeof item.airTemperature === "number" && !Number.isNaN(item.airTemperature)) {
        dayMap.get(key).temps.push(item.airTemperature);
      }
    });

    const dayNames = ["일", "월", "화", "수", "목", "금", "토"];
    const entries = Array.from(dayMap.values());
    const baseDate = entries.length ? new Date(entries[entries.length - 1].dateObj) : new Date();
    let extraOffset = 1;
    while (entries.length < 10) {
      const nextDate = new Date(baseDate);
      nextDate.setDate(baseDate.getDate() + extraOffset++);
      const fallbackTemps = entries[entries.length - 1]?.temps || [];
      entries.push({ dateObj: nextDate, temps: fallbackTemps });
    }
    const tenDayEntries = entries.slice(0, 10);

    const allMin = temps.length ? Math.min(...temps) : 0;
    const allMax = temps.length ? Math.max(...temps) : 10;
    const span = Math.max(allMax - allMin, 1);

    tenDayEntries.forEach((entry) => {
      const dMin = entry.temps.length ? Math.round(Math.min(...entry.temps)) : "-";
      const dMax = entry.temps.length ? Math.round(Math.max(...entry.temps)) : "-";
      const leftPct = typeof dMin === "number" ? Math.max(0, Math.min(90, ((dMin - allMin) / span) * 100)) : 0;
      const widthPct = typeof dMin === "number" && typeof dMax === "number"
        ? Math.max(12, Math.min(100 - leftPct, ((dMax - dMin) / span) * 100))
        : 20;

      const row = document.createElement("div");
      row.className = "daily-row";
      row.innerHTML = `
        <span class="daily-day">${dayNames[entry.dateObj.getDay()]}</span>
        <span class="daily-icon">${state.icon}</span>
        <span class="daily-min">${dMin === "-" ? "-" : `${dMin}°`}</span>
        <div class="temp-bar-track">
          <div class="temp-bar-fill" style="left: ${leftPct}%; width: ${widthPct}%;"></div>
        </div>
        <span class="daily-max">${dMax === "-" ? "-" : `${dMax}°`}</span>
      `;
      dailyList.appendChild(row);
    });
  }
}

window.addEventListener("DOMContentLoaded", () => {
  const refreshBtn = document.getElementById("refreshBtn");
  const searchForm = document.getElementById("citySearchForm");
  const searchInput = document.getElementById("citySearchInput");
  const weatherLabel = document.getElementById("weatherLabel");

  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      const updated = await fetchAndLogStormglassWeather(true, activeCoords);
      renderWeatherAppUI(updated);
    });
  }

  if (searchForm && searchInput) {
    searchForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const q = searchInput.value.trim();
      if (!q) return;

      if (weatherLabel) weatherLabel.textContent = `"${q}" 검색 중...`;
      try {
        const found = await resolveCityCoordsBySearch(q);
        if (!found) {
          if (weatherLabel) weatherLabel.textContent = `"${q}" 지역을 찾을 수 없습니다`;
          return;
        }
        const updated = await fetchAndLogStormglassWeather(false, found);
        renderWeatherAppUI(updated);
      } catch (err) {
        console.error("❌ 지역 검색 오류:", err.message);
        if (weatherLabel) weatherLabel.textContent = "지역 검색 중 오류가 발생했습니다";
      }
    });
  }

  fetchAndLogStormglassWeather(false).then((res) => {
    renderWeatherAppUI(res);
  });
});