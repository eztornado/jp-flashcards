import React from "react";
import { Navigate } from "react-router-dom";
import { Alert, Button, Center, Loader, Stack, Text } from "@mantine/core";
import { useAuth } from "../contexts/AuthContext";
import { useSubscription } from "../contexts/SubscriptionContext";

interface ProtectedRouteProps {
  children: React.ReactNode;
  requireAdmin?: boolean;
  /** Permite entrar aunque no haya suscripción (p. ej. /suscripcion). */
  allowUnsubscribed?: boolean;
}

export function ProtectedRoute({
  children,
  requireAdmin = false,
  allowUnsubscribed = false,
}: ProtectedRouteProps) {
  const { isAuthenticated, isAdmin } = useAuth();
  const { status, loading, error, refresh } = useSubscription();

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  if (requireAdmin && !isAdmin) {
    return <Navigate to="/" replace />;
  }

  if (loading && !status) {
    return (
      <Center style={{ minHeight: "100vh" }}>
        <Stack align="center">
          <Loader />
          <Text size="sm" c="dimmed">
            Comprobando tu acceso…
          </Text>
        </Stack>
      </Center>
    );
  }

  if (error && !status) {
    return (
      <Center style={{ minHeight: "100vh", padding: "1rem" }}>
        <Stack maw={420}>
          <Alert color="red">{error}</Alert>
          <Button onClick={() => refresh()}>Reintentar</Button>
        </Stack>
      </Center>
    );
  }

  if (
    status?.enforced &&
    !status.entitlement.active &&
    !allowUnsubscribed
  ) {
    return <Navigate to="/suscripcion" replace />;
  }

  return <>{children}</>;
}
