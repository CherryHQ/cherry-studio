import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'

describe('SettingGroup card header extraction', () => {
  it('lifts a leading SettingTitle outside the card and drops its trailing SettingDivider while keeping row dividers', () => {
    const { container } = render(
      <SettingGroup>
        <SettingTitle>Notification Center</SettingTitle>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>System</SettingRowTitle>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>Usage</SettingRowTitle>
        </SettingRow>
      </SettingGroup>
    )

    const section = container.querySelector('section')
    expect(section).not.toBeNull()

    const title = screen.getByText('Notification Center')
    const card = section!.children[1]
    expect(card).toBeDefined()
    expect(card.contains(title)).toBe(false)
    expect(card.contains(screen.getByText('System'))).toBe(true)
    expect(card.contains(screen.getByText('Usage'))).toBe(true)
    expect(card.querySelectorAll('[role="separator"]')).toHaveLength(1)
  })

  it('lifts a leading SettingTitle even when wrapped in a Fragment', () => {
    const { container } = render(
      <SettingGroup>
        <>
          <SettingTitle>Default Model</SettingTitle>
          <SettingDivider />
        </>
        <SettingRow>
          <SettingRowTitle>Assistant Model</SettingRowTitle>
        </SettingRow>
      </SettingGroup>
    )

    const section = container.querySelector('section')
    expect(section).not.toBeNull()

    const card = section!.children[1]
    expect(card.contains(screen.getByText('Default Model'))).toBe(false)
    expect(card.contains(screen.getByText('Assistant Model'))).toBe(true)
    expect(card.querySelectorAll('[role="separator"]')).toHaveLength(0)
  })

  it('renders a plain card without external header wrapper when no leading SettingTitle exists', () => {
    const { container } = render(
      <SettingGroup>
        <SettingRow>
          <SettingRowTitle>Enable Feature</SettingRowTitle>
        </SettingRow>
      </SettingGroup>
    )

    expect(container.querySelector('section')).toBeNull()
    expect(screen.getByText('Enable Feature')).toBeInTheDocument()
  })

  it('does not lift SettingTitle when variant is plain', () => {
    const { container } = render(
      <SettingGroup variant="plain">
        <SettingTitle>Inline Section</SettingTitle>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>Item</SettingRowTitle>
        </SettingRow>
      </SettingGroup>
    )

    expect(container.querySelector('section')).toBeNull()
    expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1)
  })
})
