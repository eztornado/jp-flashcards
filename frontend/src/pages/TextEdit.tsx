import React, { useEffect, useMemo, useState } from 'react'
import { AppShell, Badge, Button, Card, Group, Loader, NumberInput, Paper, Select, Stack, Text, TextInput, Textarea, Title } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { IconArrowBackUp, IconDeviceFloppy, IconPlayerPlay, IconPlus, IconSparkles, IconTrash, IconVolume } from '@tabler/icons-react'
import { api } from '../lib/api'
import {
  MAX_SPEAKERS,
  onJapaneseVoicesReady,
  resolveVoice,
  speakerColor,
  speakerLabel,
  speakWith,
  VOICE_SAMPLE_TEXT,
} from '../lib/tts'

type TextLine = { speaker: number; kanji: string; hiragana: string; spanish: string }

const EMPTY_LINE = (): TextLine => ({ speaker: 1, kanji: '', hiragana: '', spanish: '' })

/** Único componente para crear (/textos/nuevo) y editar (/textos/:id/editar). */
export default function TextEdit() {
  const { id } = useParams()
  const navigate = useNavigate()
  const editing = !!id

  const [loading, setLoading] = useState(editing)
  const [saving, setSaving] = useState(false)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [lines, setLines] = useState<TextLine[]>([EMPTY_LINE()])
  const [voices, setVoices] = useState<Record<number, string>>({})
  const [names, setNames] = useState<Record<number, string>>({})

  const [jaVoices, setJaVoices] = useState<SpeechSynthesisVoice[]>([])

  useEffect(() => onJapaneseVoicesReady(setJaVoices), [])

  useEffect(() => {
    if (!editing) return
    setLoading(true)
    api.get(`/api/texts/${id}`)
      .then(({ data }) => {
        setTitle(data.title ?? '')
        setDescription(data.description ?? '')
        setLines(
          (data.content?.lines ?? []).length > 0
            ? data.content.lines
            : [EMPTY_LINE()],
        )
        const v: Record<number, string> = {}
        for (const [k, name] of Object.entries(data.content?.voices ?? {})) v[Number(k)] = String(name)
        setVoices(v)
        const n: Record<number, string> = {}
        for (const [k, name] of Object.entries(data.content?.names ?? {})) n[Number(k)] = String(name)
        setNames(n)
      })
      .catch(() => {
        notifications.show({ color: 'red', title: 'Error', message: 'No se pudo cargar el texto' })
        navigate('/textos')
      })
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  const usedSpeakers = useMemo(
    () => [...new Set(lines.map((l) => l.speaker))].sort((a, b) => a - b),
    [lines],
  )

  const voiceOptions = useMemo(
    () => jaVoices.map((v) => ({ value: v.name, label: `${v.name} (${v.lang})` })),
    [jaVoices],
  )

  function updateLine(index: number, patch: Partial<TextLine>) {
    setLines((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)))
  }

  function addLine() {
    setLines((prev) => [...prev, EMPTY_LINE()])
  }

  function removeLine(index: number) {
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== index)))
  }

  /** Asigna una voz japonesa distinta a cada interlocutor usado. */
  function autoAssignVoices() {
    if (jaVoices.length === 0) {
      notifications.show({
        color: 'orange',
        title: 'Sin voces japonesas',
        message: 'Tu navegador no tiene voces japonesas instaladas. Instala alguna (p. ej. Kyoko en macOS/iOS o Japanese en Windows) para poder asignarlas.',
      })
      return
    }
    const next: Record<number, string> = {}
    usedSpeakers.forEach((sp, i) => {
      next[sp] = jaVoices[i % jaVoices.length].name
    })
    setVoices(next)
    notifications.show({ color: 'teal', title: 'Voces asignadas', message: 'Se ha asignado una voz distinta a cada interlocutor' })
  }

  function previewSpeaker(speaker: number) {
    speakWith(VOICE_SAMPLE_TEXT, resolveVoice(voices[speaker], jaVoices))
  }

  function validate(): string | null {
    if (!title.trim()) return 'El título es obligatorio'
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]
      if (!l.kanji.trim() || !l.hiragana.trim() || !l.spanish.trim()) {
        return `La línea ${i + 1} está incompleta: japonés (kanji), hiragana y traducción son obligatorios`
      }
    }
    return null
  }

  async function save() {
    const problem = validate()
    if (problem) {
      notifications.show({ color: 'red', title: 'Revisa el formulario', message: problem })
      return
    }
    setSaving(true)
    // Solo se guardan voces/nombres de los interlocutores realmente usados
    const usedVoices: Record<string, string> = {}
    const usedNames: Record<string, string> = {}
    for (const sp of usedSpeakers) {
      if (voices[sp]) usedVoices[String(sp)] = voices[sp]
      if (names[sp]?.trim()) usedNames[String(sp)] = names[sp].trim()
    }
    const payload = {
      title: title.trim(),
      description: description.trim(),
      content: { lines, voices: usedVoices, names: usedNames },
    }
    try {
      const { data } = editing
        ? await api.put(`/api/texts/${id}`, payload)
        : await api.post('/api/texts', payload)
      notifications.show({ color: 'teal', title: 'Guardado', message: editing ? 'Texto actualizado' : 'Texto creado' })
      navigate(`/textos/${data.id}`)
    } catch (e: any) {
      notifications.show({ color: 'red', title: 'Error al guardar', message: e?.response?.data?.error || 'No se pudo guardar el texto' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <AppShell header={{ height: 60 }}>
      <AppShell.Header>
        <Group px="md" h="100%" align="center" justify="space-between">
          <Title order={4}>{editing ? 'Editar texto' : 'Nuevo texto'}</Title>
          <Group gap="xs">
            <Button variant="subtle" component={Link} to="/textos" leftSection={<IconArrowBackUp size={16} />}>
              Cancelar
            </Button>
            <Button onClick={save} loading={saving} leftSection={<IconDeviceFloppy size={16} />}>
              Guardar
            </Button>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Main>
        {loading ? (
          <Group justify="center" py="xl"><Loader /></Group>
        ) : (
          <Stack p="md" gap="md" maw={860} style={{ margin: '0 auto' }}>
            <Card withBorder radius="md" p="md">
              <Stack gap="sm">
                <TextInput
                  label="Título"
                  placeholder="P. ej. Diálogo: presentándonos en Tokio"
                  value={title}
                  onChange={(e) => setTitle(e.currentTarget.value)}
                  required
                />
                <Textarea
                  label="Descripción"
                  placeholder="Descripción breve del texto (opcional)"
                  value={description}
                  onChange={(e) => setDescription(e.currentTarget.value)}
                  autosize
                  minRows={2}
                  maxRows={4}
                />
              </Stack>
            </Card>

            {/* Asignación de voces TTS por interlocutor */}
            <Card withBorder radius="md" p="md">
              <Stack gap="sm">
                <Group justify="space-between" align="center">
                  <Title order={5}>Interlocutores y voces TTS</Title>
                  <Button
                    size="compact-sm"
                    variant="light"
                    color="grape"
                    leftSection={<IconSparkles size={14} />}
                    onClick={autoAssignVoices}
                  >
                    Auto-asignar voces distintas
                  </Button>
                </Group>
                {jaVoices.length === 0 && (
                  <Text size="sm" c="orange">
                    Tu navegador aún no ha cargado voces japonesas. Instala al menos una voz japonesa
                    (p. ej. en Windows: Configuración → Voz → Añadir voces → Japonés) y recarga la página.
                  </Text>
                )}
                {usedSpeakers.length === 0 && (
                  <Text size="sm" c="dimmed">Añade líneas al diálogo para configurar sus interlocutores.</Text>
                )}
                {usedSpeakers.map((sp) => (
                  <Paper key={sp} withBorder p="sm" radius="md">
                    <Stack gap="xs">
                      <Group justify="space-between" align="center" wrap="nowrap">
                        <Badge color={speakerColor(sp)} variant="filled">{speakerLabel(sp, names)}</Badge>
                        <Button
                          size="compact-sm"
                          variant="light"
                          leftSection={<IconVolume size={14} />}
                          onClick={() => previewSpeaker(sp)}
                        >
                          Probar voz
                        </Button>
                      </Group>
                      <Group grow align="end">
                        <TextInput
                          label="Nombre visible"
                          placeholder={`Interlocutor ${sp}`}
                          value={names[sp] ?? ''}
                          onChange={(e) => setNames((prev) => ({ ...prev, [sp]: e.currentTarget.value }))}
                        />
                        <Select
                          label="Voz TTS japonesa"
                          placeholder={voiceOptions.length ? 'Elige una voz' : 'Sin voces japonesas'}
                          data={voiceOptions}
                          value={voices[sp] ?? null}
                          onChange={(value) => setVoices((prev) => ({ ...prev, [sp]: value ?? '' }))}
                          searchable
                          clearable
                        />
                      </Group>
                    </Stack>
                  </Paper>
                ))}
              </Stack>
            </Card>

            {/* Líneas del diálogo */}
            <Card withBorder radius="md" p="md">
              <Stack gap="sm">
                <Title order={5}>Líneas del diálogo</Title>
                {lines.map((line, i) => (
                  <Paper key={i} withBorder p="sm" radius="md">
                    <Stack gap="xs">
                      <Group justify="space-between" align="center">
                        <NumberInput
                          label="Interlocutor"
                          min={1}
                          max={MAX_SPEAKERS}
                          value={line.speaker}
                          onChange={(val) => updateLine(i, { speaker: Number(val) || 1 })}
                          w={140}
                        />
                        <Button
                          size="compact-sm"
                          variant="light"
                          color="red"
                          leftSection={<IconTrash size={14} />}
                          onClick={() => removeLine(i)}
                          disabled={lines.length <= 1}
                        >
                          Quitar línea
                        </Button>
                      </Group>
                      <TextInput
                        label="Japonés (kanji)"
                        placeholder="こんにちは、田中です。"
                        value={line.kanji}
                        onChange={(e) => updateLine(i, { kanji: e.currentTarget.value })}
                        required
                      />
                      <TextInput
                        label="Japonés (hiragana)"
                        placeholder="こんにちは、たなかです。"
                        value={line.hiragana}
                        onChange={(e) => updateLine(i, { hiragana: e.currentTarget.value })}
                        required
                      />
                      <TextInput
                        label="Traducción (español)"
                        placeholder="Hola, soy Tanaka."
                        value={line.spanish}
                        onChange={(e) => updateLine(i, { spanish: e.currentTarget.value })}
                        required
                      />
                    </Stack>
                  </Paper>
                ))}
                <Button variant="light" leftSection={<IconPlus size={16} />} onClick={addLine} w="fit-content">
                  Añadir línea
                </Button>
              </Stack>
            </Card>
          </Stack>
        )}
      </AppShell.Main>
    </AppShell>
  )
}
