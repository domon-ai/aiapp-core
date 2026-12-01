import type { HTMLAttributes, KeyboardEventHandler, ReactNode, RefObject } from 'react'
import type { LexicalEditor } from 'lexical'

export type BusyEnterBehavior = 'queue' | 'steer'
export type InputSubmitMode = BusyEnterBehavior
export type ComposerSubmitGesture = 'enter' | 'accelerated'

export interface MessageSubmissionState {
  readonly sessionId?: string
  readonly model?: { readonly provider: string; readonly name: string; readonly effort?: string }
  readonly runMode: 'default' | 'plan' | 'goal'
  readonly running: boolean
  readonly newSession: boolean
  readonly agentPreset?: string
}

export interface MessageSubmission {
  readonly timestamp: number
  readonly source?: 'click' | 'enter'
  readonly mode: InputSubmitMode
  readonly state?: MessageSubmissionState
}

export type DraftAttachmentId = string & { readonly __brand: 'DraftAttachmentId' }

export interface Occurrence {
  readonly occurrenceId: string
  readonly source: string
  readonly ref: string
  readonly label: string
  readonly appearance?: 'session' | 'file' | 'folder'
  readonly start: number
  readonly end: number
  readonly clipboardText: string
}

export type DraftReference = Omit<Occurrence, 'occurrenceId'>

export interface DraftQuote {
  readonly offset: number
  readonly length: number
  readonly text: string
  readonly summary?: {
    readonly source?: string
    readonly title?: string
    readonly subtitle?: string
  } | undefined
}

export interface DraftCommand {
  readonly token: string
}

export interface DraftSnapshot {
  readonly text: string
  readonly references: readonly DraftReference[]
  readonly command?: DraftCommand
  readonly quotes?: readonly DraftQuote[]
}

export interface CommandClaim {
  readonly name: string
  readonly token: string
  readonly hint?: string
  readonly attachments?: boolean
  readonly submit: (args: string, attempt: SubmitAttempt) => Promise<SubmitOutcome>
}

export type PickOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'claimed'; readonly claim: CommandClaim }
  | { readonly kind: 'notice'; readonly level: 'info' | 'error'; readonly text: string }

export interface SubmitOutcome {
  readonly accepted: boolean
  readonly message?: string
}

export interface InputState {
  readonly draft: string
  readonly attachmentIds: readonly DraftAttachmentId[]
  readonly draftRev: number
  readonly phase: 'plain' | 'adjudicating' | 'claimed' | 'submitting' | 'sending'
  readonly claim?: {
    readonly name: string
    readonly token: string
    readonly hint?: string
    readonly attachments?: boolean
  }
  readonly occurrences: readonly Occurrence[]
  readonly queue: readonly unknown[]
}

export interface SubmitAttempt {
  readonly seq: number
  readonly signal: AbortSignal
  readonly draftSnapshot: string
  readonly occurrences: readonly Occurrence[]
  readonly quotes: readonly DraftQuote[]
  readonly attachmentIds: readonly DraftAttachmentId[]
  readonly mode: InputSubmitMode
  readonly submission?: MessageSubmission
}

export type InputEvent =
  | { readonly type: 'draft-changed'; readonly command: CommandClaim | undefined }
  | { readonly type: 'claim'; readonly claim: CommandClaim }
  | {
    readonly type: 'enter'
    readonly allowEmpty?: boolean
    readonly mode: InputSubmitMode
    readonly draft: string
    readonly occurrences: readonly Occurrence[]
    readonly quotes: readonly DraftQuote[]
    readonly attachmentIds: readonly DraftAttachmentId[]
    readonly submission?: MessageSubmission
  }
  | { readonly type: 'adjudicated'; readonly attempt: SubmitAttempt; readonly outcome: PickOutcome }
  | { readonly type: 'adjudication-failed'; readonly attempt: SubmitAttempt; readonly message: string }
  | {
    readonly type: 'submit-settled'
    readonly attempt: SubmitAttempt
    readonly ok: boolean
    readonly command: CommandClaim | undefined
    readonly outcome?: SubmitOutcome
    readonly message?: string
  }
  | {
    readonly type: 'sink-settled'
    readonly attempt: SubmitAttempt
    readonly ok: boolean
    readonly outcome?: SubmitOutcome
    readonly message?: string
  }
  | { readonly type: 'release' }

export type InputEffect =
  | { readonly type: 'adjudicate'; readonly attempt: SubmitAttempt; readonly draft: string }
  | { readonly type: 'begin-submit'; readonly attempt: SubmitAttempt; readonly claim: CommandClaim; readonly args: string }
  | {
    readonly type: 'default-sink'
    readonly attempt: SubmitAttempt
    readonly draft: string
    readonly mode: InputSubmitMode
  }
  | { readonly type: 'notice'; readonly level: 'info' | 'error'; readonly text: string }
  | { readonly type: 'commit-draft'; readonly retainSuffixOf: string | null }

export interface SubmitSnapshot {
  readonly phase: InputState['phase']
  readonly claim?: InputState['claim']
}

export class SubmitMachine {
  get state(): SubmitSnapshot
  get sendingAttempt(): SubmitAttempt | undefined
  dispatch(ev: InputEvent): readonly InputEffect[]
}

export interface ComposerContentEditableProps extends HTMLAttributes<HTMLDivElement> {
  readonly editor: LexicalEditor | null
  readonly editable: boolean
}

export function ComposerContentEditable(props: ComposerContentEditableProps): ReactNode

export interface DecoratorPortalsProps {
  readonly editor: LexicalEditor | null
}

export function DecoratorPortals(props: DecoratorPortalsProps): ReactNode

export interface DraftEditorProps {
  readonly classNames: Readonly<Record<string, string>>
  readonly editor: LexicalEditor | null
  readonly scrollRef: RefObject<HTMLDivElement>
  readonly editable: boolean
  readonly editorDisabled: boolean
  readonly phase: InputState['phase'] | 'inert'
  readonly placeholderText: string
  readonly ariaLabel: string
  readonly workspaceTrigger: boolean
  readonly workspacePickerOpen: boolean
  readonly onWorkspaceKeyDown: KeyboardEventHandler<HTMLDivElement>
  readonly hint: string | null
  readonly showPlaceholder: boolean
}

export function DraftEditor(props: DraftEditorProps): ReactNode
