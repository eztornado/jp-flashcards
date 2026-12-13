import React, { useEffect, useState } from 'react'
import { AppShell, Badge, Button, Card, Grid, Group, Stack, Text, Title, TextInput } from '@mantine/core'
import { IconMessages, IconSearch } from '@tabler/icons-react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'

type TextSummary = {
  id: number
  title: string
  description: string
  lineCount: number
  speakerCount: number
  created_at?: string
  updated_at?: string
}

export default function Texts() {
  const [items, setItems] = useState<TextSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')

  useEffect(() => {
    setLoading(true)
    const params = search.trim() ? '?search=' + encodeURIComponent(search.trim()) : ''
    api.get('/api/texts' + params)
      .then(({ data }) => setItems(data.items ?? []))
      .catch(() => setItems([]))
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search])

  return (
    <AppShell header={{ height: 60 }}>
      <AppShell.Header>
        <Group px="md" h="100%" align="center" justify="space-between">
          <Group>
            <IconMessages size={22} />
            <Title order={4}>Textos</Title>
          </Group>
          <Button component={Link} to="/">Volver</Button>
        </Group>
      </AppShell.Header>

      <AppShell.Main>
        <Stack p="md" gap="md">
          <TextInput
            placeholder="Buscar por título o descripción..."
            leftSection={<IconSearch size={16} />}
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
            maw={420}
          />

          {loading && <Text c="dimmed">Cargando textos...</Text>}
          {!loading && items.length === 0 && (
            <Text c="dimmed" ta="center" py="xl">
              Todavía no hay textos de diálogo disponibles
            </Text>
          )}

          <Grid>
            {items.map((t) => (
              <Grid.Col key={t.id} span={{ base: 12, sm: 6, md: 4 }}>
                <Card shadow="sm" padding="lg" radius="md" withBorder h="100%">
                  <Stack gap="xs" h="100%" justify="space-between">
                    <Stack gap="xs">
                      <Title order={5}>{t.title}</Title>
                      {t.description && (
                        <Text size="sm" c="dimmed" lineClamp={3}>{t.description}</Text>
                      )}
                      <Group gap="xs">
                        <Badge variant="light" color="blue">{t.lineCount} líneas</Badge>
                        <Badge variant="light" color="grape">{t.speakerCount} interlocutores</Badge>
                      </Group>
                      {t.updated_at && (
                        <Badge variant="light" color="gray" w="fit-content">
                          Actualizada: {new Date(t.updated_at).toLocaleDateString('es-ES')}
                        </Badge>
                      )}
                    </Stack>
                    <Button component={Link} to={`/textos/${t.id}`} variant="light" color="blue" fullWidth mt="xs">
                      Abrir texto
                    </Button>
                  </Stack>
                </Card>
              </Grid.Col>
            ))}
          </Grid>
        </Stack>
      </AppShell.Main>
    </AppShell>
  )
}
