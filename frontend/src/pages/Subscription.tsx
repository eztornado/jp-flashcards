import React, { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Container,
  Divider,
  Group,
  List,
  Loader,
  Paper,
  Stack,
  Text,
  ThemeIcon,
  Title,
} from "@mantine/core";
import {
  IconAlertCircle,
  IconBrandGooglePlay,
  IconCheck,
  IconCrown,
  IconGift,
  IconLogout,
  IconRefresh,
} from "@tabler/icons-react";
import { useAuth } from "../contexts/AuthContext";
import { useSubscription } from "../contexts/SubscriptionContext";

const benefits = [
  "Todos los niveles, lecciones y explicaciones de gramática",
  "Vocabulario y kanji ilimitados",
  "Repaso espaciado que recuerda lo que te cuesta",
  "Ejercicios tipo Duolingo y minijuegos",
  "Escritura de kanji con reconocimiento local",
];

export default function SubscriptionPage() {
  const { logout } = useAuth();
  const { status, loading, error, refresh, checkout, portal } = useSubscription();
  const [params] = useSearchParams();
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const navigate = useNavigate();

  const active = status?.entitlement.active ?? false;
  const trial =
    status?.entitlement.source === "legacy_trial" ||
    status?.entitlement.status === "trialing";

  const handleCheckout = async (plan: string) => {
    setBusy(plan);
    setActionError("");
    try {
      await checkout(plan);
    } catch (err: any) {
      setActionError(
        err?.response?.data?.message || "No se pudo iniciar el pago con Stripe.",
      );
    } finally {
      setBusy(null);
    }
  };

  const handlePortal = async () => {
    setBusy("portal");
    setActionError("");
    try {
      await portal();
    } catch (err: any) {
      setActionError(
        err?.response?.data?.message || "No se pudo abrir la gestión de la suscripción.",
      );
    } finally {
      setBusy(null);
    }
  };

  const handleLogout = () => {
    logout();
    navigate("/login");
  };

  if (loading && !status) {
    return (
      <Container size="sm" pt={100}>
        <Stack align="center">
          <Loader />
          <Text c="dimmed">Comprobando tu acceso…</Text>
        </Stack>
      </Container>
    );
  }

  if (error && !status) {
    return (
      <Container size="sm" pt={80}>
        <Paper p="xl" radius="lg" withBorder>
          <Stack>
            <Alert color="red" icon={<IconAlertCircle />}>
              {error}
            </Alert>
            <Button leftSection={<IconRefresh size={16} />} onClick={() => refresh()}>
              Reintentar
            </Button>
            <Button variant="subtle" color="red" onClick={handleLogout}>
              Cerrar sesión
            </Button>
          </Stack>
        </Paper>
      </Container>
    );
  }

  return (
    <Container size="sm" py="xl">
      <Stack gap="lg">
        <Group justify="space-between">
          <Group gap="xs">
            <ThemeIcon size={38} radius="md" color="red">
              <IconCrown size={22} />
            </ThemeIcon>
            <div>
              <Title order={3}>Suscripción</Title>
              <Text size="xs" c="dimmed">
                JP Flashcards · Vocabulario Japonés
              </Text>
            </div>
          </Group>
          <Button variant="subtle" color="red" leftSection={<IconLogout size={16} />} onClick={handleLogout}>
            Salir
          </Button>
        </Group>

        {params.get("success") && (
          <Alert color="teal" icon={<IconCheck />} title="Pago completado">
            Stripe ha confirmado el pago. Puede tardar unos segundos en reflejarse;
            si no aparece, pulsa «Actualizar estado».
          </Alert>
        )}
        {params.get("canceled") && (
          <Alert color="yellow" icon={<IconAlertCircle />} title="Pago cancelado">
            No se ha realizado ningún cargo.
          </Alert>
        )}

        {active ? (
          <Paper p="xl" radius="lg" withBorder>
            <Stack>
              <Group justify="space-between">
                <Group>
                  <ThemeIcon color="teal" size={44} radius="xl">
                    <IconCheck size={24} />
                  </ThemeIcon>
                  <div>
                    <Title order={4}>
                      {status?.entitlement.source === "disabled"
                        ? "Acceso abierto"
                        : trial
                          ? "Prueba activa"
                          : "Suscripción activa"}
                    </Title>
                    <Text size="sm" c="dimmed">
                      {status?.entitlement.source === "admin"
                        ? "Cuenta de administración"
                        : trial
                          ? `Te quedan ${status?.entitlement.daysRemaining ?? 0} días de prueba`
                          : status?.entitlement.currentPeriodEnd
                            ? `Renueva el ${new Date(status.entitlement.currentPeriodEnd).toLocaleDateString("es-ES")}`
                            : "Acceso completo"}
                    </Text>
                  </div>
                </Group>
                <Badge color={trial ? "yellow" : "teal"} variant="light">
                  {status?.entitlement.status}
                </Badge>
              </Group>

              <Alert color="blue" variant="light" icon={<IconGift />}>
                {status?.subscription?.provider === "google_play" ? (
                  <Text size="sm">
                    Esta suscripción se gestiona en Google Play. Puedes cancelarla
                    desde tu cuenta de Google Play.
                  </Text>
                ) : (
                  <Text size="sm">
                    Puedes cambiar de plan, método de pago o cancelar desde el portal
                    de cliente de Stripe.
                  </Text>
                )}
              </Alert>

              <Group>
                {status?.subscription?.provider === "stripe" ? (
                  <Button
                    onClick={handlePortal}
                    loading={busy === "portal"}
                    variant="light"
                  >
                    Gestionar suscripción
                  </Button>
                ) : null}
                <Button component={Link} to="/">
                  Volver a estudiar
                </Button>
                <Button variant="subtle" onClick={() => refresh()}>
                  Actualizar estado
                </Button>
              </Group>
            </Stack>
          </Paper>
        ) : (
          <>
            <Paper p="xl" radius="lg" withBorder>
              <Stack>
                <Group>
                  <ThemeIcon color="red" size={44} radius="xl">
                    <IconCrown size={24} />
                  </ThemeIcon>
                  <div>
                    <Title order={3}>
                      {status?.entitlement.source === "legacy_trial"
                        ? "Tu prueba de bienvenida ha terminado"
                        : "Tu acceso ha terminado"}
                    </Title>
                    <Text size="sm" c="dimmed">
                      Activa la suscripción para seguir con todo el contenido.
                    </Text>
                  </div>
                </Group>

                <List
                  spacing="xs"
                  icon={
                    <ThemeIcon color="teal" size={20} radius="xl">
                      <IconCheck size={13} />
                    </ThemeIcon>
                  }
                >
                  {benefits.map((benefit) => (
                    <List.Item key={benefit}>
                      <Text size="sm">{benefit}</Text>
                    </List.Item>
                  ))}
                </List>
              </Stack>
            </Paper>

            {actionError && (
              <Alert color="red" icon={<IconAlertCircle />}>
                {actionError}
              </Alert>
            )}

            <Card padding="lg" radius="lg" withBorder>
              <Stack>
                <Group justify="space-between">
                  <Title order={4}>Planes</Title>
                  <Badge color="yellow" variant="light">
                    2 días gratis
                  </Badge>
                </Group>
                <Text size="sm" c="dimmed">
                  Elige un plan. El primer cargo se hará cuando termine la prueba de
                  2 días; puedes cancelar antes sin coste.
                </Text>

                {status?.products?.stripe?.length ? (
                  status.products.stripe.map((product) => (
                    <Paper key={product.id} p="md" radius="md" withBorder>
                      <Group justify="space-between">
                        <div>
                          <Text fw={700}>
                            {product.period === "yearly" ? "Plan anual" : "Plan mensual"}
                          </Text>
                          <Text size="xs" c="dimmed">
                            Prueba de {product.trialDays ?? 2} días · pago con tarjeta
                          </Text>
                        </div>
                        <Button
                          onClick={() => handleCheckout(product.period)}
                          loading={busy === product.period}
                        >
                          Empezar prueba
                        </Button>
                      </Group>
                    </Paper>
                  ))
                ) : (
                  <Alert color="blue" icon={<IconAlertCircle />}>
                    El pago con tarjeta todavía no está configurado. Estamos
                    terminando de conectar Stripe.
                  </Alert>
                )}

                <Divider />
                <Text size="xs" c="dimmed">
                  ¿Ya pagaste? Si compraste desde la app Android, la suscripción se
                  verifica con la cuenta de Google Play. Si compraste en la web, inicia
                  sesión con la misma cuenta y pulsa «Actualizar estado».
                </Text>
                <Group>
                  <Button variant="light" leftSection={<IconRefresh size={16} />} onClick={() => refresh()}>
                    Actualizar estado
                  </Button>
                  <Anchor href="https://play.google.com/store/account/subscriptions" target="_blank">
                    <Group gap={4}>
                      <IconBrandGooglePlay size={14} />
                      Suscripciones de Google Play
                    </Group>
                  </Anchor>
                </Group>
              </Stack>
            </Card>
          </>
        )}

        <Divider />
        <Group justify="center" gap="md">
          <Anchor href={status?.termsUrl || "/terminos"} target="_blank" size="xs">
            Términos
          </Anchor>
          <Anchor href={status?.privacyUrl || "/privacidad"} target="_blank" size="xs">
            Privacidad
          </Anchor>
        </Group>
      </Stack>
    </Container>
  );
}
