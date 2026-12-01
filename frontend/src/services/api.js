const API_BASE_URL = (import.meta.env.VITE_API_URL || "http://localhost:8000").replace(/\/$/, "");
const MAX_ATTEMPTS = getPositiveInteger(import.meta.env.VITE_API_MAX_ATTEMPTS, 8);
const INITIAL_RETRY_DELAY_MS = getPositiveInteger(
  import.meta.env.VITE_API_INITIAL_RETRY_DELAY_MS,
  1000,
);
const MAX_RETRY_DELAY_MS = getPositiveInteger(
  import.meta.env.VITE_API_MAX_RETRY_DELAY_MS,
  10000,
);
const HEALTH_TIMEOUT_MS = getPositiveInteger(
  import.meta.env.VITE_API_HEALTH_TIMEOUT_MS,
  10000,
);
const PREDICTION_TIMEOUT_MS = getPositiveInteger(
  import.meta.env.VITE_API_PREDICTION_TIMEOUT_MS,
  60000,
);

function getPositiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

class BackendUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "BackendUnavailableError";
    this.retryableBackendUnavailable = true;
  }
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (timedOut) {
      throw new Error(`The request timed out after ${timeoutMs / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function readError(response) {
  try {
    const data = await response.json();
    return data.error?.message || data.error || `Request failed with status ${response.status}`;
  } catch {
    return `Request failed with status ${response.status}`;
  }
}

function wait(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function waitForBackend(onStatus) {
  let lastError;
  let initializing = false;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    onStatus(
      attempt === 1
        ? "Connecting to ML server..."
        : initializing
          ? "Initializing prediction engine..."
          : "Waking up ML server...",
    );

    let response;
    try {
      response = await fetchWithTimeout(
        `${API_BASE_URL}/health`,
        { method: "GET" },
        HEALTH_TIMEOUT_MS,
      );
    } catch (error) {
      lastError = error;
      initializing = false;
    }

    if (response) {
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429
      ) {
        throw new Error(await readError(response));
      }

      let health;
      try {
        health = await response.json();
      } catch {
        health = null;
      }

      if (response.ok && health?.status === "ok" && health?.model === "loaded") {
        return;
      }

      initializing = health?.model === "unavailable";
      lastError = new Error(
        response.status >= 500
          ? `Health check failed with status ${response.status}.`
          : "The backend is not ready yet.",
      );
    }

    if (attempt < MAX_ATTEMPTS) {
      const delayMs = Math.min(
        INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1),
        MAX_RETRY_DELAY_MS,
      );
      await wait(delayMs);
    }
  }

  const detail = lastError?.message ? ` Last check: ${lastError.message}` : "";
  throw new BackendUnavailableError(
    `The ML server is still unavailable after ${MAX_ATTEMPTS} attempts. Please try again.${detail}`,
  );
}

async function predictRequest(options, onStatus) {
  await waitForBackend(onStatus);
  onStatus("Generating prediction...");

  const response = await fetchWithTimeout(
    `${API_BASE_URL}/predict`,
    options,
    PREDICTION_TIMEOUT_MS,
  );
  if (!response.ok) throw new Error(await readError(response));
  return response;
}

export async function predictText(text, onStatus = () => {}) {
  const response = await predictRequest(
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    },
    onStatus,
  );
  return response.json();
}

export async function predictCsv(file, onStatus = () => {}) {
  const formData = new FormData();
  formData.append("file", file);
  const response = await predictRequest(
    { method: "POST", body: formData },
    onStatus,
  );
  return {
    blob: await response.blob(),
    graphData: response.headers.get("X-Graph-Data"),
    statistics: response.headers.get("X-Sentiment-Statistics"),
  };
}

export { API_BASE_URL };
