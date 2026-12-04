import axios from "axios";

// Production: use relative paths (nginx proxies /api to backend)
// Dev: set VITE_API_URL to point to backend directly
const API_BASE_URL = import.meta.env.VITE_API_URL || "";

export const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    "Content-Type": "application/json",
  },
});

// Request interceptor: inject JWT token
api.interceptors.request.use((config) => {
  const authData = localStorage.getItem("auth");
  if (authData) {
    try {
      const { token } = JSON.parse(authData);
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Invalid auth data, ignore
    }
  }
  // Remove default Content-Type for FormData (let axios set it with boundary)
  if (config.data instanceof FormData) {
    delete config.headers['Content-Type'];
  }
  return config;
});

// Response interceptor: handle 401
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      // Clear auth data and redirect to login
      localStorage.removeItem("auth");
      if (window.location.pathname !== "/login") {
        window.location.href = "/login";
      }
    }
    if (
      error.response?.status === 402 &&
      window.location.pathname !== "/suscripcion"
    ) {
      window.location.href = "/suscripcion";
    }
    return Promise.reject(error);
  }
);
