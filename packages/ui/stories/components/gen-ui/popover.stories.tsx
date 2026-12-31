import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Popover'>> = {
  title: 'Gen UI/Popover',
  tags: ['autodocs'],
  ...genUiMeta('Popover', (popover) => [
    { ...popover, children: ['note', 'save'] },
    { type: 'Input', id: 'note', props: { label: 'Note', name: 'note', required: true } },
    { type: 'Button', id: 'save', props: { label: 'Add note', message: 'Add this note to my report. {note}' } }
  ])
}

export default meta
export const Default: StoryObj<typeof meta> = { args: { label: 'Annotate report' } }
