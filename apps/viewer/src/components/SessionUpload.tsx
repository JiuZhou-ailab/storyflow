/**
 * SessionUpload - File upload component for session JSON files
 *
 * Supports:
 * - Click to browse files
 * - Drag and drop
 * - Paste from clipboard
 */

import { useTranslation } from 'react-i18next'
import { useState, useCallback, useRef, useEffect } from 'react'
import type { StoredSession } from '@craft-agent/core'
import { Upload, FileJson, AlertCircle } from 'lucide-react'

const messageTypes = new Set(['user', 'assistant', 'tool', 'error', 'status', 'info', 'warning', 'plan', 'auth-request'])

function isValidMessage(message: StoredSession['messages'][number]) {
  return message != null && typeof message.id === 'string' && message.id.length > 0 &&
    messageTypes.has(message.type) && typeof message.content === 'string' &&
    (message.timestamp == null || typeof message.timestamp === 'number')
}

interface SessionUploadProps {
  onSessionLoad: (session: StoredSession) => void
}

export function SessionUpload({ onSessionLoad }: SessionUploadProps) {
  const { t } = useTranslation()
  const [isDragging, setIsDragging] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const parseSession = useCallback((text: string) => {
    let data: StoredSession
    try {
      data = JSON.parse(text)
    } catch {
      setError(t('viewer.invalidJson'))
      return
    }

    if (!data || typeof data.id !== 'string' || !data.id || !Array.isArray(data.messages)) {
      setError(t('viewer.invalidSession'))
      return
    }

    const index = data.messages.findIndex(message => !isValidMessage(message))
    if (index !== -1) {
      setError(t('viewer.invalidMessage', { position: index + 1 }))
      return
    }

    setError(null)
    onSessionLoad(data)
  }, [onSessionLoad, t])

  const parseSessionFile = useCallback(async (file: File) => {
    if (!file.name.toLowerCase().endsWith('.json')) {
      setError('Please upload a JSON file')
      return
    }

    try {
      parseSession(await file.text())
    } catch {
      setError('Failed to parse JSON file')
    }
  }, [parseSession])

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)
  }, [])

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)

    const file = e.dataTransfer.files[0]
    if (file) {
      parseSessionFile(file)
    }
  }, [parseSessionFile])

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) {
      parseSessionFile(file)
    }
  }, [parseSessionFile])

  const handleClick = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  // Handle paste from clipboard
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text')
      if (text) parseSession(text)
    }

    window.addEventListener('paste', handlePaste)
    return () => window.removeEventListener('paste', handlePaste)
  }, [parseSession])

  return (
    <div className="w-full max-w-xl">
      <button
        type="button"
        onClick={handleClick}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`
          drop-zone w-full cursor-pointer focus-visible:outline-2 focus-visible:outline-accent rounded-lg border-2 border-dashed p-12
          flex flex-col items-center justify-center gap-4
          transition-all duration-200
          ${isDragging
            ? 'active border-accent bg-accent/5'
            : 'border-foreground/10 hover:border-foreground/20 hover:bg-foreground/3'
          }
        `}
      >
        <span className={`
          p-4 rounded-full
          ${isDragging ? 'bg-accent/10 text-accent' : 'bg-foreground/5 text-foreground/50'}
        `}>
          {isDragging ? (
            <FileJson className="w-8 h-8" />
          ) : (
            <Upload className="w-8 h-8" />
          )}
        </span>

        <span className="text-center">
          <span className="block text-lg font-medium text-foreground">
            {isDragging ? 'Drop session file here' : 'Upload session JSON'}
          </span>
          <span className="block mt-1 text-sm text-foreground/50">
            Drag and drop, click to browse, or paste from clipboard
          </span>
        </span>
      </button>
      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        onChange={handleFileSelect}
        className="hidden"
      />

      {error && (
        <div role="alert" className="mt-4 flex items-center gap-2 p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="mt-6 text-center text-xs text-foreground/30">
        <p>Session files are processed locally in your browser.</p>
        <p>No data is uploaded to any server.</p>
      </div>
    </div>
  )
}
