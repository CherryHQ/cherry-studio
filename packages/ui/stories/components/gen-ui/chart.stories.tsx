import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Chart'>> = {
  title: 'Gen UI/Chart',
  tags: ['autodocs'],
  ...genUiMeta('Chart')
}

export default meta
type Story = StoryObj<typeof meta>

export const Bar: Story = {
  args: {
    type: 'bar',
    title: 'Revenue by channel ($k)',
    categories: ['Sep', 'Oct', 'Nov'],
    series: [
      { name: 'Online', values: [52, 61, 70] },
      { name: 'Stores', values: [48, 50, 58] }
    ]
  }
}

export const Line: Story = {
  args: {
    type: 'line',
    title: 'Daily active users',
    categories: ['Week 1', 'Week 2', 'Week 3', 'Week 4'],
    series: [{ name: 'DAU', values: [12000, 13400, 12900, 15100] }]
  }
}

export const Pie: Story = {
  args: {
    type: 'pie',
    title: 'Sales by category',
    categories: ['Electronics', 'Home', 'Apparel'],
    series: [{ name: 'Share', values: [45, 30, 25] }]
  }
}
