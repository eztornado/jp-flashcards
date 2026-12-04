import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "./AuthContext";

export interface SubscriptionProduct {
  id: string;
  period: "monthly" | "yearly" | string;
  trialDays: number;
}

export interface Entitlement {
  active: boolean;
  enforced: boolean;
  source: "disabled" | "admin" | "subscription" | "legacy_trial" | "none";
  status: string;
  provider: string | null;
  productId: string | null;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  autoRenew: boolean;
  cancelAtPeriodEnd: boolean;
  daysRemaining: number | null;
}

export interface SubscriptionStatus {
  enforced: boolean;
  entitlement: Entitlement;
  subscription: {
    provider: string;
    productId: string | null;
    status: string;
    currentPeriodEnd: string | null;
    trialEnd: string | null;
    autoRenew: boolean;
    cancelAtPeriodEnd: boolean;
  } | null;
  providers: {
    googlePlay: boolean;
    stripe: boolean;
  };
  products: {
    googlePlay: SubscriptionProduct[];
    stripe: SubscriptionProduct[];
  };
  legacyTrialHours: number;
  mock: boolean;
  termsUrl: string;
  privacyUrl: string;
}

interface SubscriptionContextType {
  status: SubscriptionStatus | null;
  loading: boolean;
  error: string;
  refresh: () => Promise<void>;
  checkout: (plan: string) => Promise<void>;
  portal: () => Promise<void>;
}

const SubscriptionContext = createContext<SubscriptionContextType | undefined>(undefined);

export function SubscriptionProvider({ children }: { children: React.ReactNode }) {
  const { token } = useAuth();
  const [status, setStatus] = useState<SubscriptionStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    if (!token) {
      setStatus(null);
      setError("");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const { data } = await api.get<SubscriptionStatus>("/api/subscription/status");
      setStatus(data);
    } catch (err: any) {
      setError(
        err?.response?.data?.message ||
          err?.response?.data?.error ||
          "No se pudo comprobar la suscripción.",
      );
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const checkout = async (plan: string) => {
    const { data } = await api.post("/api/subscription/stripe/checkout", { plan });
    if (data?.url) window.location.href = data.url;
  };

  const portal = async () => {
    const { data } = await api.post("/api/subscription/stripe/portal");
    if (data?.url) window.location.href = data.url;
  };

  return (
    <SubscriptionContext.Provider
      value={{ status, loading, error, refresh, checkout, portal }}
    >
      {children}
    </SubscriptionContext.Provider>
  );
}

export function useSubscription() {
  const context = useContext(SubscriptionContext);
  if (!context) {
    throw new Error("useSubscription must be used within SubscriptionProvider");
  }
  return context;
}
