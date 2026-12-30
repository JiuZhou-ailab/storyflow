// input: Structured agent questions and a response callback
// output: Accessible tabbed option pages and a free-form answer path
// pos: Human-in-the-loop paged input for ask_user_question

import * as React from 'react'
import { Check, CircleHelp, Send, X } from 'lucide-react'
import { usePendingAction } from '../usePendingAction'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import type { UserQuestionRequest as UserQuestionRequestType } from '../../../../../shared/types'
import type { UserQuestionResponse } from './types'

interface UserQuestionRequestProps {
  request: UserQuestionRequestType
  onResponse: (response: UserQuestionResponse) => void | Promise<void>
  unstyled?: boolean
}

export function UserQuestionRequest({
  request,
  onResponse,
  unstyled = false,
}: UserQuestionRequestProps) {
  const { t } = useTranslation()
  const { run: respond, pending, failure } = usePendingAction(onResponse)
  const [selected, setSelected] = React.useState<Record<string, string[]>>({})
  const [custom, setCustom] = React.useState<Record<string, string>>({})
  const previousSelections = React.useRef<Record<string, string[]>>({})
  const [activeQuestion, setActiveQuestion] = React.useState('0')

  const buildAnswers = React.useCallback(() => Object.fromEntries(
    request.questions.flatMap((question) => {
      const freeform = custom[question.question]?.trim()
      const choices = selected[question.question] ?? []
      const answer = freeform || choices.join(', ')
      return answer ? [[question.question, answer]] : []
    }),
  ), [custom, request.questions, selected])

  const answers = buildAnswers()
  const canSubmit = Object.keys(answers).length === request.questions.length

  return (
    <div className={cn(
      'flex h-full flex-col overflow-hidden bg-info/5',
      !unstyled && 'rounded-[8px] border border-info/30 shadow-middle',
    )}>
      <Tabs
        value={activeQuestion}
        onValueChange={setActiveQuestion}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="shrink-0 border-b border-border/50 px-4 pt-3">
          <div className="mb-2 flex items-center gap-2 text-sm font-medium">
            <CircleHelp className="h-4 w-4 text-info" />
            {t('chat.questionRequired', '需要你的选择')}
          </div>
          <div className="overflow-x-auto">
            <TabsList
              aria-label={t('chat.questionRequired', '需要你的选择')}
              className="h-8 min-w-max justify-start rounded-none bg-transparent p-0"
            >
              {request.questions.map((question, index) => {
                const answered = Boolean(answers[question.question])
                return (
                  <TabsTrigger
                    key={`${index}:${question.question}`}
                    value={String(index)}
                    className="h-8 max-w-[220px] gap-1.5 rounded-t-[6px] rounded-b-none border-b-2 border-transparent px-3 text-xs shadow-none data-[state=active]:border-info data-[state=active]:bg-foreground/[0.05] data-[state=active]:shadow-none"
                  >
                    <span className="shrink-0 text-muted-foreground">{index + 1}</span>
                    <span className="truncate">{question.header || question.question}</span>
                    {answered ? <Check className="h-3 w-3 shrink-0 text-success" aria-label="已回答" /> : null}
                  </TabsTrigger>
                )
              })}
            </TabsList>
          </div>
        </div>

        {request.questions.map((question, index) => (
          <TabsContent
            key={`${index}:${question.question}`}
            value={String(index)}
            className="mt-0 min-h-0 flex-1 overflow-y-auto p-4"
          >
            <fieldset disabled={pending} className="space-y-2">
              <legend className="text-xs font-medium text-foreground">
                {question.question}
              </legend>
              <div className="grid gap-1.5">
                {question.options.map((option) => {
                  const checked = selected[question.question]?.includes(option.label) ?? false
                  return (
                    <label
                      key={option.label}
                      className={cn(
                        'flex cursor-pointer gap-2 rounded-md border px-3 py-2 text-xs transition-colors',
                        checked ? 'border-info/50 bg-info/10' : 'border-border/50 bg-foreground/[0.03] hover:bg-foreground/[0.06]',
                      )}
                    >
                      <input
                        type={question.multiSelect ? 'checkbox' : 'radio'}
                        name={question.question}
                        checked={checked}
                        className="accent-info [.dark_&]:[color-scheme:dark]"
                        onChange={() => {
                          setCustom(current => ({ ...current, [question.question]: '' }))
                          setSelected(current => {
                            const existing = current[question.question] ?? []
                            return {
                              ...current,
                              [question.question]: question.multiSelect
                                ? checked
                                  ? existing.filter(value => value !== option.label)
                                  : [...existing, option.label]
                                : [option.label],
                            }
                          })
                        }}
                      />
                      <span>
                        <span className="font-medium text-foreground">{option.label}</span>
                        <span className="ml-1.5 text-muted-foreground">{option.description}</span>
                      </span>
                    </label>
                  )
                })}
                <input
                  value={custom[question.question] ?? ''}
                  onChange={(event) => {
                    const value = event.target.value
                    const questionKey = question.question
                    setCustom(current => ({ ...current, [questionKey]: value }))
                    setSelected(current => {
                      if (value.trim()) {
                        if (!previousSelections.current[questionKey]) {
                          previousSelections.current[questionKey] = current[questionKey] ?? []
                        }
                        return { ...current, [questionKey]: [] }
                      }
                      const restored = previousSelections.current[questionKey]
                      if (!restored) return current
                      delete previousSelections.current[questionKey]
                      return { ...current, [questionKey]: restored }
                    })
                  }}
                  placeholder={t('chat.questionOther', '其他答案…')}
                  className="h-8 rounded-md border border-border/50 bg-foreground/[0.03] px-3 text-xs outline-none focus:border-info/60"
                />
              </div>
            </fieldset>
          </TabsContent>
        ))}
      </Tabs>
      <div className="flex shrink-0 items-center gap-2 border-t border-border/50 px-3 py-2">
        <Button
          size="sm"
          className="h-7 gap-1.5"
          disabled={pending || !canSubmit}
          onClick={() => respond({ type: 'user_question', answers })}
        >
          <Send className="h-3.5 w-3.5" />
          {t('common.submit', '提交')}
        </Button>
        <Button
          disabled={pending}
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5"
          onClick={() => respond({ type: 'user_question', answers: {}, cancelled: true })}
        >
          <X className="h-3.5 w-3.5" />
          {t('common.cancel', '取消')}
        </Button>
        {pending && <span role="status" className="text-xs">{t('chat.submittingResponse')}</span>}
        {failure && (
          <span role="alert" className="max-h-16 min-w-0 overflow-y-auto break-words text-xs text-destructive">
            {failure.reason}
          </span>
        )}
      </div>
    </div>
  )
}
