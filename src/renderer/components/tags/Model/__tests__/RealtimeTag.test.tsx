import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { expect, it, vi } from 'vitest'

import { createUniqueModelId, MODEL_CAPABILITY } from '@shared/data/types/model'

import { getModelDisplayTags, ModelTag, type ModelDisplayTagSource } from '../ModelTag'

vi.unmock('@cherrystudio/ui')

it('identifies a realtime model without marking ordinary audio input models as realtime', async () => {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
  const audioModel: ModelDisplayTagSource = {
    id: createUniqueModelId('openai', 'audio'),
    providerId: 'openai',
    name: 'Audio model',
    capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION]
  }
  const realtimeModel = {
    ...audioModel,
    id: createUniqueModelId('openai', 'realtime'),
    name: 'Realtime model',
    capabilities: [...audioModel.capabilities, MODEL_CAPABILITY.REALTIME]
  }
  render(
    [audioModel, realtimeModel].map((model) => (
      <section key={model.id} aria-label={model.name}>
        {getModelDisplayTags(model).map((tag) => (
          <ModelTag key={tag} tag={tag} showTooltip />
        ))}
      </section>
    ))
  )

  const audio = within(screen.getByRole('region', { name: 'Audio model' }))
  const realtime = within(screen.getByRole('region', { name: 'Realtime model' }))
  expect(audio.queryByText('Realtime')).not.toBeInTheDocument()
  await user.hover(realtime.getByText('Realtime'))
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Supports realtime conversation')
})
