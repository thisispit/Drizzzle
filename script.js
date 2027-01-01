// OpenWeatherMap API key.
// Note: this is a client-side app with no backend, so the key is visible in source.
// Restrict it to your domain (HTTP referrer) in the OpenWeatherMap dashboard.
const API_KEY = '2a3174d3d9351fef4e64629ee8de0c3a';

const WEATHER_URL = 'https://api.openweathermap.org/data/2.5/weather';
const FORECAST_URL = 'https://api.openweathermap.org/data/2.5/forecast';
const AIR_URL = 'https://api.openweathermap.org/data/2.5/air_pollution';
const RAINVIEWER_URL = 'https://api.rainviewer.com/public/weather-maps.json';

const STORAGE_KEYS = {
    units: 'drizzzle:units',
    recent: 'drizzzle:recent',
    last: 'drizzzle:last',
    cache: 'drizzzle:cache'
};

const WEATHER_CLASSES = ['sunny', 'cloudy', 'rainy', 'stormy', 'snowy', 'foggy'];
const TIME_CLASSES = ['time-day', 'time-dawn', 'time-dusk', 'time-night'];
const MAX_RECENT = 6;

const AQI_LEVELS = {
    1: { label: 'Good', color: '#4caf50' },
    2: { label: 'Fair', color: '#cddc39' },
    3: { label: 'Moderate', color: '#ff9800' },
    4: { label: 'Poor', color: '#f44336' },
    5: { label: 'Very poor', color: '#9c27b0' }
};

const state = {
    units: readJSON(STORAGE_KEYS.units, 'metric') === 'imperial' ? 'imperial' : 'metric',
    recent: sanitizeRecent(readJSON(STORAGE_KEYS.recent, [])),
    data: null,
    stale: false,
    query: null,
    requestId: 0
};

const radar = {
    map: null,
    layer: null,
    host: '',
    frames: [],
    pastCount: 0,
    index: 0,
    timer: null,
    open: false
};

let leafletPromise = null;

/* ---------- Small helpers ---------- */

function $(id) {
    return document.getElementById(id);
}

function readJSON(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function writeJSON(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // Storage unavailable (private mode / quota) - app still works in memory.
    }
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[ch]));
}

function sanitizeRecent(list) {
    if (!Array.isArray(list)) return [];
    return list
        .filter((item) => item && typeof item.q === 'string' && typeof item.label === 'string')
        .slice(0, MAX_RECENT);
}

function showSection(el, visible) {
    if (!el) return;
    el.classList.toggle('is-hidden', !visible);
    el.classList.toggle('is-visible', visible);
}

/* ---------- Units ---------- */

function convertTemp(celsius) {
    return state.units === 'imperial' ? celsius * 9 / 5 + 32 : celsius;
}

function formatTemp(celsius) {
    return `${Math.round(convertTemp(celsius))}°`;
}

function formatWind(metersPerSecond) {
    if (state.units === 'imperial') {
        return `${Math.round(metersPerSecond * 2.23694)} mph`;
    }
    return `${Math.round(metersPerSecond * 3.6)} km/h`;
}

function updateUnitLabel() {
    const button = $('unitToggle');
    if (!button) return;
    button.textContent = state.units === 'metric' ? '°C' : '°F';
    button.title = state.units === 'metric' ? 'Switch to Fahrenheit' : 'Switch to Celsius';
    button.setAttribute('aria-label', button.title);
}

function toggleUnits() {
    state.units = state.units === 'metric' ? 'imperial' : 'metric';
    writeJSON(STORAGE_KEYS.units, state.units);
    updateUnitLabel();
    if (state.data) renderAll(state.data, state.stale);
}

/* ---------- Time helpers ---------- */

function updateTime() {
    const now = new Date();
    const time = now.toLocaleTimeString('en-US', {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit'
    });
    const el = $('current-time');
    if (el) el.textContent = time;
}

// Returns a Date whose UTC fields equal the wall-clock time in the city.
function cityDate(unixSeconds, offsetSeconds) {
    return new Date((unixSeconds + (offsetSeconds || 0)) * 1000);
}

function formatCityTime(unixSeconds, offsetSeconds) {
    return cityDate(unixSeconds, offsetSeconds).toISOString().slice(11, 16);
}

function getDayPhase(current) {
    const sys = current && current.sys ? current.sys : {};
    if (!sys.sunrise || !sys.sunset) return 'day';
    const now = Date.now() / 1000;
    const windowSeconds = 3600;
    if (now < sys.sunrise - windowSeconds) return 'night';
    if (now < sys.sunrise + windowSeconds) return 'dawn';
    if (now < sys.sunset - windowSeconds) return 'day';
    if (now < sys.sunset + windowSeconds) return 'dusk';
    return 'night';
}

/* ---------- API ---------- */

async function fetchJSON(url) {
    const response = await fetch(url);
    let body = null;
    try {
        body = await response.json();
    } catch {
        // Non-JSON body (e.g. gateway error page)
    }
    if (!response.ok) {
        const error = new Error((body && body.message) || `Request failed (${response.status})`);
        error.status = response.status;
        throw error;
    }
    return body;
}

async function fetchCurrent(query) {
    const params = query.type === 'coords'
        ? `lat=${encodeURIComponent(query.lat)}&lon=${encodeURIComponent(query.lon)}`
        : `q=${encodeURIComponent(query.q)}`;
    try {
        return await fetchJSON(`${WEATHER_URL}?${params}&appid=${API_KEY}&units=metric`);
    } catch (err) {
        if (err.status === 404) {
            err.userMessage = `City "${query.q}" not found. Please check spelling and try again.`;
        } else if (err.status === 401) {
            err.userMessage = 'Weather service key error. Please try again later.';
        } else if (err.status === 429) {
            err.userMessage = 'Too many requests. Please try again later.';
        }
        throw err;
    }
}

function queryKey(query) {
    if (query.type === 'coords') {
        return `coords:${Number(query.lat).toFixed(2)},${Number(query.lon).toFixed(2)}`;
    }
    return `city:${query.q.toLowerCase()}`;
}

/* ---------- Loading flow ---------- */

async function loadWeather(query) {
    const requestId = ++state.requestId;
    state.query = query;
    showLoading();

    let current;
    try {
        current = await fetchCurrent(query);
    } catch (err) {
        if (requestId !== state.requestId) return;
        const cached = readJSON(STORAGE_KEYS.cache, null);
        if (cached && cached.key === queryKey(query) && cached.data && cached.data.current) {
            state.data = cached.data;
            state.stale = true;
            renderAll(cached.data, true);
            return;
        }
        showError(
            err.userMessage ||
            (err.status ? err.message : 'Connection failed. Please check your internet connection.')
        );
        return;
    }
    if (requestId !== state.requestId) return;

    const { lat, lon } = current.coord || {};
    const [forecast, aqi] = await Promise.all([
        fetchJSON(`${FORECAST_URL}?lat=${lat}&lon=${lon}&appid=${API_KEY}&units=metric`).catch(() => null),
        fetchJSON(`${AIR_URL}?lat=${lat}&lon=${lon}&appid=${API_KEY}`).catch(() => null)
    ]);
    if (requestId !== state.requestId) return;

    const data = { current, forecast, aqi };
    state.data = data;
    state.stale = false;

    writeJSON(STORAGE_KEYS.cache, { key: queryKey(query), savedAt: Date.now(), data });
    if (query.type === 'city') {
        writeJSON(STORAGE_KEYS.last, { type: 'city', q: current.name });
    } else if (current.coord) {
        writeJSON(STORAGE_KEYS.last, { type: 'coords', lat: current.coord.lat, lon: current.coord.lon });
    }
    addRecent(current);
    renderAll(data, false);
}

function showLoading() {
    if (radar.open) closeRadar();
    $('weather-result').innerHTML = `
        <div class="loading fade-in">
            <div class="loading-spinner"></div>
            <p>Loading weather data...</p>
        </div>
    `;
    showSection(document.querySelector('.outfit-section'), false);
    const outfit = $('outfit');
    if (outfit) outfit.innerHTML = '';
    showSection($('forecast-section'), false);
    showSection($('radarToggle'), false);
    showSection($('radar-section'), false);
}

function showError(message) {
    $('weather-result').innerHTML = `
        <div class="error-message fade-in">
            <div class="error-icon">⚠️</div>
            <p>${escapeHtml(message)}</p>
        </div>
    `;
}

function renderAll(data, stale) {
    displayWeather(data.current, data.aqi, stale);
    renderForecast(data.forecast, data.current.timezone || 0);
    recommendOutfit(data.current.weather[0].main, data.current.main.temp, data.forecast);
    showSection($('radarToggle'), true);
    updateUnitLabel();
}

/* ---------- Current weather ---------- */

function displayWeather(current, air, stale) {
    const weather = current.weather[0];
    const weatherMain = weather.main;
    const colorClass = getWeatherColor(weatherMain);
    const weatherIcon = getWeatherIcon(weatherMain);
    const phase = getDayPhase(current);
    const timezone = current.timezone || 0;

    changeBackground(weatherMain, phase);

    const wind = current.wind ? formatWind(current.wind.speed) : 'N/A';
    const sunrise = current.sys && current.sys.sunrise
        ? formatCityTime(current.sys.sunrise, timezone)
        : '—';
    const sunset = current.sys && current.sys.sunset
        ? formatCityTime(current.sys.sunset, timezone)
        : '—';

    let aqiValue = '<span class="detail-value">—</span>';
    const aqiCode = air && air.list && air.list[0] && air.list[0].main ? air.list[0].main.aqi : null;
    const aqiInfo = aqiCode ? AQI_LEVELS[aqiCode] : null;
    if (aqiInfo) {
        aqiValue = `<span class="detail-value aqi-value" style="color:${aqiInfo.color}">${aqiInfo.label}</span>`;
    }

    const unitLetter = state.units === 'metric' ? 'C' : 'F';

    $('weather-result').innerHTML = `
        <div class="weather-display fade-in">
            ${stale ? '<div class="stale-notice">Offline — showing saved data</div>' : ''}
            <div class="weather-icon ${colorClass} bounce-in">${weatherIcon}</div>
            <div class="location slide-in">${escapeHtml(current.name)}, ${escapeHtml(current.sys.country)}</div>
            <div class="temperature pulse">${Math.round(convertTemp(current.main.temp))}<span class="temp-unit">°${unitLetter}</span></div>
            <div class="description fade-in">${escapeHtml(weather.description)}</div>

            <div class="weather-details slide-up">
                <div class="detail-item">
                    <div class="detail-icon">💧</div>
                    <div class="detail-info">
                        <span class="detail-label">Humidity</span>
                        <span class="detail-value">${current.main.humidity}%</span>
                    </div>
                </div>
                <div class="detail-item">
                    <div class="detail-icon">💨</div>
                    <div class="detail-info">
                        <span class="detail-label">Wind</span>
                        <span class="detail-value">${wind}</span>
                    </div>
                </div>
                <div class="detail-item">
                    <div class="detail-icon">🌡️</div>
                    <div class="detail-info">
                        <span class="detail-label">Feels like</span>
                        <span class="detail-value">${formatTemp(current.main.feels_like)}</span>
                    </div>
                </div>
                <div class="detail-item">
                    <div class="detail-icon">🌅</div>
                    <div class="detail-info">
                        <span class="detail-label">Sunrise</span>
                        <span class="detail-value">${sunrise}</span>
                    </div>
                </div>
                <div class="detail-item">
                    <div class="detail-icon">🌇</div>
                    <div class="detail-info">
                        <span class="detail-label">Sunset</span>
                        <span class="detail-value">${sunset}</span>
                    </div>
                </div>
                <div class="detail-item">
                    <div class="detail-icon">🍃</div>
                    <div class="detail-info">
                        <span class="detail-label">Air quality</span>
                        ${aqiValue}
                    </div>
                </div>
            </div>
        </div>
    `;
}

/* ---------- Forecast ---------- */

function buildForecast(forecast, timezone) {
    if (!forecast || !Array.isArray(forecast.list)) return [];

    const days = new Map();
    for (const entry of forecast.list) {
        const local = cityDate(entry.dt, timezone);
        const key = local.toISOString().slice(0, 10);
        if (!days.has(key)) {
            days.set(key, { key, date: local, entries: [] });
        }
        days.get(key).entries.push({ entry, local });
    }

    const todayKey = cityDate(Date.now() / 1000, timezone).toISOString().slice(0, 10);
    const result = [];

    for (const day of days.values()) {
        let rep = day.entries[0].entry;
        let bestDelta = Infinity;
        let min = Infinity;
        let max = -Infinity;
        let pop = 0;

        for (const { entry, local } of day.entries) {
            min = Math.min(min, entry.main.temp_min);
            max = Math.max(max, entry.main.temp_max);
            pop = Math.max(pop, entry.pop || 0);
            const delta = Math.abs(local.getUTCHours() - 13);
            if (delta < bestDelta) {
                bestDelta = delta;
                rep = entry;
            }
        }

        result.push({
            key: day.key,
            label: day.key === todayKey
                ? 'Today'
                : day.date.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
            icon: getWeatherIcon(rep.weather[0].main),
            high: max,
            low: min,
            pop
        });
    }

    return result.slice(0, 5);
}

function renderForecast(forecast, timezone) {
    const strip = $('forecast-strip');
    const section = $('forecast-section');
    if (!strip || !section) return;

    const days = buildForecast(forecast, timezone);
    if (!days.length) {
        strip.innerHTML = '';
        showSection(section, false);
        return;
    }

    strip.innerHTML = days.map((day) => {
        const pop = Math.round(day.pop * 100);
        const popHtml = pop >= 10 ? `<div class="forecast-pop">💧 ${pop}%</div>` : '';
        return `
            <div class="forecast-card" title="${escapeHtml(day.label)}">
                <div class="forecast-day">${escapeHtml(day.label)}</div>
                <div class="forecast-icon">${day.icon}</div>
                <div class="forecast-temps">
                    <span class="forecast-high">${formatTemp(day.high)}</span>
                    <span class="forecast-low">${formatTemp(day.low)}</span>
                </div>
                ${popHtml}
            </div>
        `;
    }).join('');

    showSection(section, true);
}

/* ---------- Recent searches ---------- */

function addRecent(current) {
    if (!current || !current.name) return;
    const q = current.name;
    const label = current.sys && current.sys.country
        ? `${current.name}, ${current.sys.country}`
        : current.name;
    state.recent = [{ q, label }, ...state.recent.filter((item) => item.q.toLowerCase() !== q.toLowerCase())]
        .slice(0, MAX_RECENT);
    writeJSON(STORAGE_KEYS.recent, state.recent);
    renderRecent();
}

function renderRecent() {
    const row = $('recent');
    const container = $('recent-chips');
    if (!row || !container) return;

    if (!state.recent.length) {
        container.innerHTML = '';
        showSection(row, false);
        return;
    }

    const chips = state.recent.map((item) => `
        <button class="recent-chip" type="button" data-city="${escapeHtml(item.q)}">${escapeHtml(item.label)}</button>
    `).join('');

    container.innerHTML = `${chips}<button class="recent-clear" type="button" title="Clear recent searches" aria-label="Clear recent searches">✕</button>`;
    showSection(row, true);
}

/* ---------- Outfit recommendation ---------- */

function getRainChance(forecast) {
    if (!forecast || !Array.isArray(forecast.list) || !forecast.list.length) return 0;
    const upcoming = forecast.list.slice(0, 8);
    return Math.round(Math.max(...upcoming.map((slot) => slot.pop || 0)) * 100);
}

function recommendOutfit(weather, temperature, forecast) {
    const outfit = getOutfitRecommendation(weather, temperature, getRainChance(forecast));
    const container = $('outfit');
    if (!container) return;

    container.innerHTML = `
        <div class="outfit-display fade-in">
            <div class="outfit-main">
                <div class="outfit-icons">
                    ${outfit.icons.join(' ')}
                </div>
                <div class="outfit-text">
                    <div class="outfit-title">${escapeHtml(outfit.title)}</div>
                    <div class="outfit-details">${escapeHtml(outfit.description)}</div>
                    ${outfit.accessories ? `<div class="outfit-accessories">🎒 ${escapeHtml(outfit.accessories)}</div>` : ''}
                    ${outfit.colors ? `<div class="outfit-colors">🎨 ${escapeHtml(outfit.colors)}</div>` : ''}
                </div>
            </div>
        </div>
    `;
    showSection(document.querySelector('.outfit-section'), true);
}

function getOutfitRecommendation(weather, temperature, rainChance = 0) {
    const recommendation = {
        icons: [],
        title: '',
        description: '',
        accessories: '',
        colors: ''
    };

    if (temperature >= 30) {
        recommendation.icons = ['👕', '🩳'];
        recommendation.title = 'Hot Weather';
        recommendation.description = 'Light, breathable clothing';
        recommendation.colors = 'Light colors (white, beige, pastels) to reflect heat';
        recommendation.accessories = 'Sunglasses, sun hat, sunscreen';
    } else if (temperature >= 25) {
        recommendation.icons = ['👕', '👖'];
        recommendation.title = 'Warm Weather';
        recommendation.description = 'Comfortable summer attire';
        recommendation.colors = 'Bright or light colors';
        recommendation.accessories = 'Sunglasses, light cap';
    } else if (temperature >= 20) {
        recommendation.icons = ['👕', '👖'];
        recommendation.title = 'Pleasant Weather';
        recommendation.description = 'Light layers work well';
        recommendation.colors = 'Any colors you like';
        recommendation.accessories = 'Light scarf or cardigan';
    } else if (temperature >= 15) {
        recommendation.icons = ['🧥', '👕'];
        recommendation.title = 'Cool Weather';
        recommendation.description = 'Light jacket recommended';
        recommendation.colors = 'Medium tones work well';
        recommendation.accessories = 'Light jacket, long sleeves';
    } else if (temperature >= 10) {
        recommendation.icons = ['🧥', '👖'];
        recommendation.title = 'Chilly Weather';
        recommendation.description = 'Warm layers needed';
        recommendation.colors = 'Darker colors for warmth';
        recommendation.accessories = 'Warm jacket, scarf';
    } else if (temperature >= 0) {
        recommendation.icons = ['🧥', '👖', '🧤'];
        recommendation.title = 'Cold Weather';
        recommendation.description = 'Heavy winter clothing';
        recommendation.colors = 'Dark colors (navy, black, brown)';
        recommendation.accessories = 'Winter coat, gloves, warm hat';
    } else {
        recommendation.icons = ['🧥', '👖', '🧤', '🧣'];
        recommendation.title = 'Very Cold';
        recommendation.description = 'Full winter gear essential';
        recommendation.colors = 'Dark, warm colors';
        recommendation.accessories = 'Heavy coat, gloves, scarf, warm boots';
    }

    const wetWeather = ['Rain', 'Drizzle', 'Thunderstorm', 'Snow'].includes(weather);
    switch (weather) {
        case 'Rain':
        case 'Drizzle':
            recommendation.accessories += ', umbrella ☂️, raincoat 🧥';
            recommendation.colors = 'Waterproof materials in any color';
            break;
        case 'Thunderstorm':
            recommendation.accessories += ', umbrella ☂️, waterproof jacket';
            recommendation.description += ' — stay indoors if possible';
            break;
        case 'Snow':
            recommendation.accessories += ', winter boots 🥾, warm socks';
            recommendation.colors = 'Dark colors (better heat absorption)';
            if (!recommendation.icons.includes('🧤')) recommendation.icons.push('🧤');
            if (!recommendation.icons.includes('🧣')) recommendation.icons.push('🧣');
            break;
        case 'Clear':
            if (temperature > 25) {
                recommendation.accessories += ', sunglasses 🕶️, sun hat 👒';
            }
            break;
        case 'Mist':
        case 'Fog':
            recommendation.accessories += ', visibility gear if driving';
            break;
    }

    if (!wetWeather && rainChance >= 50) {
        recommendation.accessories += `, umbrella ☂️ (${rainChance}% chance of rain)`;
    }

    return recommendation;
}

/* ---------- Weather icons & backgrounds ---------- */

function getWeatherIcon(weather) {
    switch (weather) {
        case 'Clear':
            return '☀️';
        case 'Clouds':
            return '☁️';
        case 'Rain':
            return '🌧️';
        case 'Drizzle':
            return '🌦️';
        case 'Thunderstorm':
            return '⛈️';
        case 'Snow':
            return '❄️';
        case 'Mist':
        case 'Fog':
            return '🌫️';
        default:
            return '🌤️';
    }
}

function getWeatherColor(weather) {
    switch (weather) {
        case 'Clear':
            return 'sunny';
        case 'Clouds':
            return 'cloudy';
        case 'Rain':
        case 'Drizzle':
            return 'rainy';
        case 'Thunderstorm':
            return 'stormy';
        case 'Snow':
            return 'snowy';
        case 'Mist':
        case 'Fog':
            return 'foggy';
        default:
            return '';
    }
}

let lightningIntervalId = null;

function changeBackground(weather, phase = 'day') {
    const body = document.body;
    const bgKey = `${weather}|${phase}`;
    if (body.dataset.bgKey === bgKey) return;
    body.dataset.bgKey = bgKey;

    [...WEATHER_CLASSES, ...TIME_CLASSES].forEach((cls) => body.classList.remove(cls));

    document.querySelectorAll('.rain-animation, .cloud, .snow-animation, .sun-particles, .lightning-flash, .fog-layer')
        .forEach((el) => el.remove());

    if (lightningIntervalId !== null) {
        clearInterval(lightningIntervalId);
        lightningIntervalId = null;
    }

    body.classList.add(`time-${phase}`);

    switch (weather) {
        case 'Clear':
            body.classList.add('sunny');
            if (phase !== 'night') createSunParticles();
            createClouds(2);
            break;
        case 'Clouds':
            body.classList.add('cloudy');
            createClouds(4);
            break;
        case 'Rain':
        case 'Drizzle':
            body.classList.add('rainy');
            createRain();
            createClouds(3);
            break;
        case 'Thunderstorm':
            body.classList.add('stormy');
            createRain();
            createClouds(3);
            createLightning();
            break;
        case 'Snow':
            body.classList.add('snowy');
            createSnow();
            createClouds(2);
            break;
        case 'Mist':
        case 'Fog':
            body.classList.add('foggy');
            createFog();
            createClouds(5);
            break;
        default:
            break;
    }
}

function createRain() {
    const rainContainer = document.createElement('div');
    rainContainer.className = 'rain-animation';

    for (let i = 0; i < 50; i++) {
        const drop = document.createElement('div');
        drop.className = 'rain-drop';
        drop.style.left = Math.random() * 100 + '%';
        drop.style.animationDuration = (Math.random() * 0.8 + 0.6) + 's';
        drop.style.animationDelay = Math.random() * 2 + 's';
        drop.style.cssText += `
            background: linear-gradient(to bottom, rgba(138, 196, 255, 0.9), rgba(52, 152, 219, 0.6));
            box-shadow: 0 0 8px rgba(52, 152, 219, 0.5);
            width: 3px;
        `;
        const height = Math.random() * 15 + 20;
        drop.style.height = height + 'px';
        rainContainer.appendChild(drop);
    }

    document.body.appendChild(rainContainer);
}

function createClouds(count) {
    const maxClouds = Math.min(count, 4);
    for (let i = 0; i < maxClouds; i++) {
        const cloud = document.createElement('div');
        cloud.className = 'cloud';
        cloud.style.top = Math.random() * 50 + '%';
        cloud.style.width = (Math.random() * 80 + 40) + 'px';
        cloud.style.height = (Math.random() * 30 + 20) + 'px';
        cloud.style.animationDuration = (Math.random() * 25 + 20) + 's';
        cloud.style.animationDelay = Math.random() * 5 + 's';
        document.body.appendChild(cloud);
    }
}

function createSnow() {
    const snowContainer = document.createElement('div');
    snowContainer.className = 'snow-animation';

    for (let i = 0; i < 35; i++) {
        const flake = document.createElement('div');
        flake.className = 'snow-flake';
        flake.textContent = '❄';
        flake.style.left = Math.random() * 100 + '%';
        flake.style.animationDuration = (Math.random() * 4 + 3) + 's';
        flake.style.animationDelay = Math.random() * 2 + 's';
        flake.style.fontSize = (Math.random() * 10 + 12) + 'px';
        flake.style.cssText += `
            color: rgba(255, 255, 255, 0.95);
            text-shadow: 0 0 12px rgba(255, 255, 255, 0.6);
        `;
        snowContainer.appendChild(flake);
    }

    document.body.appendChild(snowContainer);
}

function createSunParticles() {
    const particleContainer = document.createElement('div');
    particleContainer.className = 'sun-particles';

    for (let i = 0; i < 20; i++) {
        const particle = document.createElement('div');
        particle.className = 'sun-particle';
        particle.style.left = Math.random() * 100 + '%';
        particle.style.animationDuration = (Math.random() * 8 + 6) + 's';
        particle.style.animationDelay = Math.random() * 3 + 's';
        const size = Math.random() * 8 + 6;
        particle.style.cssText += `
            width: ${size}px;
            height: ${size}px;
            background: radial-gradient(circle, rgba(255, 215, 0, 0.8), rgba(255, 140, 0, 0.6));
            box-shadow: 0 0 15px rgba(255, 215, 0, 0.5);
        `;
        particleContainer.appendChild(particle);
    }

    document.body.appendChild(particleContainer);
}

function createLightning() {
    lightningIntervalId = setInterval(() => {
        const flash = document.createElement('div');
        flash.className = 'lightning-flash';
        flash.style.cssText = `
            background: rgba(255, 255, 255, 0.4);
            box-shadow: 0 0 50px rgba(255, 255, 255, 0.6);
        `;
        document.body.appendChild(flash);
        setTimeout(() => flash.remove(), 200);
    }, 2500 + Math.random() * 4000);
}

function createFog() {
    const fogLayer = document.createElement('div');
    fogLayer.className = 'fog-layer';
    fogLayer.style.cssText = `
        background: linear-gradient(45deg,
            rgba(200, 200, 200, 0.3),
            rgba(150, 150, 150, 0.2),
            rgba(180, 180, 180, 0.3));
        backdrop-filter: blur(2px);
    `;
    document.body.appendChild(fogLayer);
}

/* ---------- Rain radar (Leaflet + RainViewer, keyless) ---------- */

function loadLeaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (leafletPromise) return leafletPromise;

    leafletPromise = new Promise((resolve, reject) => {
        const css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
        css.crossOrigin = '';
        document.head.appendChild(css);

        const script = document.createElement('script');
        script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
        script.crossOrigin = '';
        script.onload = () => resolve(window.L);
        script.onerror = () => {
            leafletPromise = null;
            reject(new Error('Could not load map library'));
        };
        document.head.appendChild(script);
    });

    return leafletPromise;
}

function ensureMap(L) {
    if (radar.map) return;
    const coord = state.data && state.data.current ? state.data.current.coord : { lat: 20, lon: 0 };
    radar.map = L.map('radar-map', { zoomControl: true, scrollWheelZoom: false })
        .setView([coord.lat, coord.lon], 7);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18,
        attribution: '© OpenStreetMap contributors'
    }).addTo(radar.map);
}

function radarTileUrl(frame) {
    return `${radar.host}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`;
}

function showRadarFrame(index) {
    const frame = radar.frames[index];
    if (!frame || !radar.layer) return;
    radar.layer.setUrl(radarTileUrl(frame));
    const time = new Date(frame.time * 1000).toLocaleTimeString('en-US', {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit'
    });
    const kind = index >= radar.pastCount ? 'forecast' : 'observed';
    $('radar-time').textContent = `Rain radar ${time} (${kind})`;
}

function stopRadarLoop() {
    if (radar.timer) {
        clearInterval(radar.timer);
        radar.timer = null;
    }
}

function startRadarLoop() {
    stopRadarLoop();
    radar.timer = setInterval(() => {
        radar.index = (radar.index + 1) % radar.frames.length;
        showRadarFrame(radar.index);
    }, 800);
}

async function initRadar() {
    const L = await loadLeaflet();
    ensureMap(L);
    radar.map.invalidateSize();

    if (!radar.frames.length) {
        const meta = await fetchJSON(RAINVIEWER_URL);
        radar.host = meta.host || 'https://tilecache.rainviewer.com';
        const past = (meta.radar && meta.radar.past) || [];
        const nowcast = (meta.radar && meta.radar.nowcast) || [];
        radar.pastCount = past.length;
        radar.frames = [...past, ...nowcast];
    }

    if (!radar.frames.length) {
        $('radar-time').textContent = 'No radar data available.';
        return;
    }

    if (!radar.layer) {
        radar.layer = L.tileLayer(radarTileUrl(radar.frames[0]), {
            opacity: 0.7,
            zIndex: 10
        }).addTo(radar.map);
    }

    radar.index = 0;
    showRadarFrame(0);
    startRadarLoop();
}

async function toggleRadar() {
    if (radar.open) {
        closeRadar();
        return;
    }
    if (!state.data) return;

    radar.open = true;
    const button = $('radarToggle');
    button.textContent = '✕ Hide radar';
    button.setAttribute('aria-expanded', 'true');
    showSection($('radar-section'), true);
    $('radar-time').textContent = 'Loading radar...';

    try {
        await initRadar();
    } catch (err) {
        console.error('Radar error:', err);
        $('radar-time').textContent = 'Radar unavailable right now.';
    }
}

function closeRadar() {
    radar.open = false;
    stopRadarLoop();
    showSection($('radar-section'), false);
    const button = $('radarToggle');
    if (button) {
        button.textContent = '🗺 Rain radar';
        button.setAttribute('aria-expanded', 'false');
    }
}

/* ---------- Geolocation ---------- */

function useMyLocation() {
    if (!navigator.geolocation) {
        showError('Location is not supported by this browser.');
        return;
    }
    showLoading();
    navigator.geolocation.getCurrentPosition(
        (position) => {
            loadWeather({
                type: 'coords',
                lat: position.coords.latitude.toFixed(4),
                lon: position.coords.longitude.toFixed(4)
            });
        },
        (error) => {
            const messages = {
                1: 'Location permission denied. Search for a city instead.',
                2: 'Location unavailable. Try again or search for a city.',
                3: 'Location request timed out. Try again or search for a city.'
            };
            showError(messages[error.code] || 'Unable to get your location.');
        },
        { timeout: 10000, maximumAge: 600000 }
    );
}

/* ---------- Events & init ---------- */

function handleSearch() {
    const input = $('city');
    const city = input.value.trim();
    if (!city) {
        showError('Please enter a city name to get weather information.');
        return;
    }
    if (city.length > 80) {
        showError('City name is too long.');
        return;
    }
    loadWeather({ type: 'city', q: city });
}

function bindEvents() {
    $('getWeather').addEventListener('click', handleSearch);

    $('city').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') handleSearch();
    });

    $('geoBtn').addEventListener('click', useMyLocation);
    $('unitToggle').addEventListener('click', toggleUnits);
    $('radarToggle').addEventListener('click', toggleRadar);

    $('recent-chips').addEventListener('click', (event) => {
        const chip = event.target.closest('.recent-chip');
        if (chip) {
            const city = chip.dataset.city || '';
            $('city').value = city;
            loadWeather({ type: 'city', q: city });
            return;
        }
        if (event.target.closest('.recent-clear')) {
            state.recent = [];
            writeJSON(STORAGE_KEYS.recent, state.recent);
            renderRecent();
        }
    });
}

function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch((err) => {
            console.warn('Service worker registration failed:', err);
        });
    });
}

function init() {
    updateTime();
    setInterval(updateTime, 1000);
    bindEvents();
    renderRecent();
    updateUnitLabel();

    const last = readJSON(STORAGE_KEYS.last, null);
    if (last && ((last.type === 'city' && typeof last.q === 'string') ||
        (last.type === 'coords' && typeof last.lat === 'number' && typeof last.lon === 'number'))) {
        loadWeather(last);
    }

    registerServiceWorker();
}

init();
