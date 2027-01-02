import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import ProviderLogoPicker from '../ProviderLogoPicker'

const translations: Record<string, string> = {
  'common.search': '搜索',
  'provider.dashscope': '千问 AI 平台',
  'provider.openai': 'OpenAI',
  'provider.new-api': 'New API'
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => translations[key] ?? key })
}))

vi.mock('@cherrystudio/ui', () => ({
  InputGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  InputGroupAddon: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  InputGroupInput: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

vi.mock('@cherrystudio/ui/icons', () => ({
  PROVIDER_ICON_META_CATALOG: { dashscope: {}, openai: {}, 'new-api': {}, bailian: {}, qwen: {} },
  loadProviderIconCatalog: () => Promise.resolve({})
}))

vi.mock('@renderer/components/ProviderAvatar', () => ({
  ProviderAvatarPrimitive: ({ providerId }: { providerId: string }) => <span data-testid={`avatar-${providerId}`} />
}))

vi.mock('@renderer/i18n/label', () => ({
  getProviderLabelKey: (id: string) => `provider.${id}`
}))

describe('ProviderLogoPicker', () => {
  it('filters by normalized name/id, pinyin initials, and multiple keywords', () => {
    render(<ProviderLogoPicker onProviderClick={vi.fn()} />)
    const search = screen.getByPlaceholderText('搜索')

    fireEvent.change(search, { target: { value: '千问AI平台' } })
    expect(screen.getByTestId('avatar-dashscope')).toBeInTheDocument()
    expect(screen.queryByTestId('avatar-openai')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'newapi' } })
    expect(screen.getByTestId('avatar-new-api')).toBeInTheDocument()

    fireEvent.change(search, { target: { value: '千问 平台' } })
    expect(screen.getByTestId('avatar-dashscope')).toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'bailian' } })
    expect(screen.getByTestId('avatar-bailian')).toBeInTheDocument()
    expect(screen.getByTestId('avatar-dashscope')).toBeInTheDocument()
  })

  it('matches curated provider aliases while keeping non-system icon keys separate', () => {
    render(<ProviderLogoPicker onProviderClick={vi.fn()} />)
    const search = screen.getByPlaceholderText('搜索')

    fireEvent.change(search, { target: { value: '阿里云百炼' } })
    expect(screen.getByTestId('avatar-dashscope')).toBeInTheDocument()
    expect(screen.queryByTestId('avatar-bailian')).not.toBeInTheDocument()
    expect(screen.queryByTestId('avatar-qwen')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: '百炼' } })
    expect(screen.getByTestId('avatar-dashscope')).toBeInTheDocument()
    expect(screen.queryByTestId('avatar-bailian')).not.toBeInTheDocument()
    expect(screen.queryByTestId('avatar-qwen')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'qwen' } })
    expect(screen.getByTestId('avatar-qwen')).toBeInTheDocument()
  })
})
