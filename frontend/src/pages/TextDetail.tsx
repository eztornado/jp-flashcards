import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AppShell, Badge, Box, Button, Card, Group, Loader, Paper, Stack, Text, Title, Tooltip } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { IconArrowBackUp, IconEdit, IconPlayerPlay, IconPlayerStop, IconTrash, IconVolume } from '@tabler/icons-react'
import { api } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import {
  onJapaneseVoicesReady,
  playLines,
  resolveVoice,
  speakerColor,
  speakerLabel,
  stopSpeaking,
  type PlayableLine,
} from '../lib/tts'

type TextLine = { speaker: number; kanji: string; hiragana: string; spanish: string }
type TextContent = { lines: TextLine[]; voices: Record<string, string>; names: Record<string, string> }
type TextFull = {
  id: number
  title: string
  description: string
  content: TextContent
  created_at?: string
  updated_at?: string
}

export default function TextDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { isAdmin } = useAuth()

  const [text, setText] = useState<TextFull | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([])
  const [playingAll, setPlayingAll] = useState(false)
  const [currentLine, setCurrentLine] = useState(-1)
  const cancelRef = useRef<(() => void) | null>(null)
  const lineRefs = useRef<Array<HTMLDivElement | null>>([])

  useEffect(() => onJapaneseVoicesReady(setVoices), [])

  useEffect(() => {
    setLoading(true)
    api.get(`/api/texts/${id}`)
      .then(({ data }) => setText(data))
      .catch((e) => setError(e?.response?.status === 404 ? 'Texto no encontrado' : 'Error cargando el texto'))
      .finally(() => setLoading(false))
    return () => stopSpeaking()
  }, [id])

  const lines = text?.content.lines ?? []
  const speakerNames = text?.content.names ?? {}
  const speakerVoices = text?.content.voices ?? {}

  const playableLines: PlayableLine[] = useMemo(
    () =>
      lines.map((l) => ({
        text: l.kanji,
        voice: resolveVoice(speakerVoices[String(l.speaker)], voices),
      })),
    [lines, speakerVoices, voices],
  )

  function playLine(index: number) {
    stopSpeaking()
    cancelRef.current?.()
    setCurrentLine(index)
    cancelRef.current = playLines([playableLines[index]], {
      onDone: () => setCurrentLine(-1),
    })
  }

  function playAll() {
    stopSpeaking()
    cancelRef.current?.()
    setPlayingAll(true)
    cancelRef.current = playLines(playableLines, {
      onLineStart: (i) => {
        setCurrentLine(i)
        lineRefs.current[i]?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      },
      onDone: () => {
        setCurrentLine(-1)
        setPlayingAll(false)
      },
    })
  }

  function stopAll() {
    cancelRef.current?.()
    stopSpeaking()
    setCurrentLine(-1)
    setPlayingAll(false)
  }

  async function deleteText() {
    if (!id || !window.confirm('¿Eliminar este texto? Esta acción no se puede deshacer.')) return
    try {
      await api.delete(`/api/texts/${id}`)
      notifications.show({ color: 'teal', title: 'Eliminado', message: 'Texto eliminado' })
      navigate('/textos')
    } catch (e: any) {
      notifications.show({ color: 'red', title: 'Error', message: e?.response?.data?.error || 'No se pudo eliminar el texto' })
    }
  }

  return (
    <AppShell header={{ height: 60 }}>
      <AppShell.Header>
        <Group px="md" h="100%" align="center" justify="space-between">
          <Group>
            <IconVolume size={20} />
            <Title order={4} lineClamp={1}>{text?.title ?? 'Texto'}</Title>
          </Group>
          <Group gap="xs">
            {isAdmin && text && (
              <>
                <Button component={Link} to={`/textos/${text.id}/editar`} variant="light" color="blue" leftSection={<IconEdit size={16} />}>
                  Editar
                </Button>
                <Button variant="light" color="red" leftSection={<IconTrash size={16} />} onClick={deleteText}>
                  Eliminar
                </Button>
              </>
            )}
            <Button component={Link} to="/textos" variant="subtle" leftSection={<IconArrowBackUp size={16} />}>
              Volver
            </Button>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Main>
        <Stack p="md" gap="md" maw={860} style={{ margin: '0 auto' }}>
          {loading && (
            <Group justify="center" py="xl"><Loader /></Group>
          )}
          {error && <Text c="red" ta="center" py="xl">{error}</Text>}

          {text && (
            <>
              {text.description && (
                <Text c="dimmed" size="sm">{text.description}</Text>
              )}

              {/* Leyenda de interlocutores con su voz asignada */}
              <Group gap="xs">
                {(text.content.lines.length > 0
                  ? [...new Set(text.content.lines.map((l) => l.speaker))].sort((a, b) => a - b)
                  : []
                ).map((sp) => (
                  <Badge
                    key={sp}
                    variant="light"
                    color={speakerColor(sp)}
                    size="lg"
                    leftSection={<span>🗣️</span>}
                  >
                    {speakerLabel(sp, speakerNames)}
                    {speakerVoices[String(sp)] && (
                      <Text span size="xs" opacity={0.7}> · {speakerVoices[String(sp)]}</Text>
                    )}
                  </Badge>
                ))}
              </Group>

              {lines.length > 0 && (
                <Button
                  leftSection={playingAll ? <IconPlayerStop size={16} /> : <IconPlayerPlay size={16} />}
                  color={playingAll ? 'red' : 'blue'}
                  onClick={playingAll ? stopAll : playAll}
                  w="fit-content"
                >
                  {playingAll ? 'Detener reproducción' : 'Reproducir todo el diálogo'}
                </Button>
              )}

              {lines.map((line, i) => {
                const isCurrent = currentLine === i
                return (
                  <Paper
                    key={i}
                    ref={(el: HTMLDivElement) => { lineRefs.current[i] = el }}
                    withBorder
                    p="md"
                    radius="md"
                    bg={isCurrent ? 'blue.0' : undefined}
                    style={{ borderColor: isCurrent ? 'var(--mantine-color-blue-6)' : undefined }}
                  >
                    <Stack gap="xs">
                      <Group justify="space-between" align="flex-start" wrap="nowrap">
                        <Group gap="xs" wrap="nowrap">
                          <Badge color={speakerColor(line.speaker)} variant="filled" size="sm">
                            {speakerLabel(line.speaker, speakerNames)}
                          </Badge>
                          <Text fw={700} size="lg" style={{ lineHeight: 1.6 }}>
                            {line.kanji}
                          </Text>
                        </Group>
                        <Tooltip label="Escuchar esta línea" position="left">
                          <Button
                            size="compact-sm"
                            variant={isCurrent ? 'filled' : 'light'}
                            color={isCurrent ? 'red' : speakerColor(line.speaker)}
                            onClick={() => (isCurrent ? stopAll() : playLine(i))}
                            leftSection={isCurrent ? <IconPlayerStop size={14} /> : <IconVolume size={14} />}
                          >
                            {isCurrent ? 'Parar' : 'Escuchar'}
                          </Button>
                        </Tooltip>
                      </Group>
                      <Box>
                        <Text size="sm" c="dimmed">{line.hiragana}</Text>
                        <Text size="sm">{line.spanish}</Text>
                      </Box>
                    </Stack>
                  </Paper>
                )
              })}
            </>
          )}
        </Stack>
      </AppShell.Main>
    </AppShell>
  )
}
