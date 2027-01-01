// Primitive Components
export { Progress } from './primitives/progress'
export { KeyboardLayerProvider, type KeyboardLayerProps } from './primitives/keyboard-layer'
export { BarVisualizer, type BarVisualizerProps, type BarVisualizerState } from './primitives/bar-visualizer'
export { VoiceInputIcon, type VoiceInputIconProps } from './primitives/voice-input-icon'
export { Avatar, AvatarBadge, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage } from './primitives/avatar'
export { default as CircularProgress, type CircularProgressProps } from './primitives/circular-progress'
export { default as CopyButton } from './primitives/copy-button'
export { default as CustomTag, type CustomTagProps } from './primitives/custom-tag'
export { Divider, type DividerProps } from './primitives/divider'
export { default as DividerWithText } from './primitives/divider-with-text'
export { default as EmojiIcon } from './primitives/emoji-icon'
export type {
  ErrorBoundaryProps,
  ErrorDetailsProps,
  ErrorFallbackProps,
  FallbackProps
} from './primitives/error-boundary'
export { ErrorBoundary, ErrorDetails, ErrorFallback } from './primitives/error-boundary'
export { default as IndicatorLight } from './primitives/indicator-light'
export {
  DialogPortalContainerProvider,
  type PortalContainer,
  PortalContainerProvider,
  useDialogPortalContainer,
  usePortalContainer
} from './primitives/portal-container'
export { default as Spinner } from './primitives/spinner'
export { DescriptionSwitch, Switch } from './primitives/switch'
export {
  NormalTooltip,
  Tooltip,
  TooltipContent,
  type TooltipProps,
  TooltipProvider,
  TooltipRoot,
  TooltipSurface,
  TooltipTrigger
} from './primitives/tooltip'

// Composite Components
export {
  ColorPicker,
  ColorPickerAlpha,
  type ColorPickerAlphaProps,
  ColorPickerEyeDropper,
  type ColorPickerEyeDropperProps,
  ColorPickerFormat,
  type ColorPickerFormatLabels,
  type ColorPickerFormatProps,
  ColorPickerHue,
  type ColorPickerHueProps,
  ColorPickerOutput,
  type ColorPickerOutputProps,
  type ColorPickerProps,
  ColorPickerSelection,
  type ColorPickerSelectionProps
} from './composites/color-picker'
export { ConfirmDialog, type ConfirmDialogProps } from './composites/confirm-dialog'
export {
  Composer,
  ComposerFooter,
  type ComposerFooterProps,
  ComposerHeader,
  type ComposerHeaderProps,
  ComposerInput,
  type ComposerInputProps,
  type ComposerProps,
  ComposerSubmit,
  type ComposerSubmitProps,
  ComposerTools,
  type ComposerToolsProps,
  composerVariants
} from './composites/composer'
export {
  type ColumnDef,
  DataTable,
  type DataTableColumnMeta,
  type DataTableProps,
  type DataTableSelection
} from './composites/data-table'
export {
  type DateTimeGranularity,
  DateTimePicker,
  type DateTimePickerLabels,
  type DateTimePickerProps
} from './composites/date-time-picker'
export { default as Ellipsis } from './composites/ellipsis'
export { default as EmojiAvatar } from './composites/emoji-avatar'
export { EmptyState, type EmptyStateIllustration, type EmptyStateProps } from './composites/empty-state'
export { Box, Center, ColFlex, Flex, RowFlex, SpaceBetweenRowFlex } from './composites/flex'
export { default as HorizontalScrollContainer } from './composites/horizontal-scroll-container'
export {
  PageSidePanel,
  PageSidePanelItem,
  type PageSidePanelItemProps,
  type PageSidePanelPlacement,
  type PageSidePanelProps,
  PageSidePanelSection,
  type PageSidePanelSectionProps
} from './composites/page-side-panel'
export { SearchInput, type SearchInputProps } from './composites/search-input'
export { SelectDropdown, type SelectDropdownProps } from './composites/select-dropdown'
export {
  DEFAULT_SELECTOR_CONTENT_HEIGHT,
  Selector,
  SelectorAction,
  type SelectorActionProps,
  type SelectorActions,
  SelectorBody,
  type SelectorBodyProps,
  SelectorContent,
  type SelectorContentProps,
  SelectorContext,
  type SelectorContextValue,
  SelectorDialogContent,
  type SelectorDialogContentProps,
  SelectorDialogRoot,
  type SelectorDialogRootProps,
  SelectorFilter,
  type SelectorFilterProps,
  SelectorFooter,
  type SelectorFooterProps,
  type SelectorItemMeta,
  type SelectorLayout,
  SelectorLayoutContext,
  SelectorList,
  type SelectorListProps,
  type SelectorMeta,
  type SelectorMountStrategy,
  SelectorMultiSelectBar,
  type SelectorMultiSelectBarProps,
  SelectorOption,
  SelectorOptionContext,
  type SelectorOptionContextValue,
  type SelectorOptionProps,
  type SelectorPresentation,
  SelectorRoot,
  type SelectorRootProps,
  SelectorSearch,
  type SelectorSearchProps,
  SelectorSelectableAction,
  type SelectorSelectableActionProps,
  type SelectorState,
  SelectorTrigger,
  type SelectorTriggerProps,
  SelectorVirtualList,
  type SelectorVirtualListProps,
  useOptionalSelector,
  useOptionalSelectorLayout,
  useSelector,
  useSelectorChromeRef,
  useSelectorLayout,
  useSelectorOption
} from './composites/selector'

// Icon Components — import from '@cherrystudio/ui/icons' path
export type { CompoundIcon, IconAvatarProps, IconComponent, IconMeta, IconProps } from './icons/types'

/* Additional Composite Components */
// CodeEditor
export {
  default as CodeEditor,
  type CodeEditorHandles,
  type CodeEditorProps,
  type CodeMirrorTheme,
  getCherryCmTheme,
  getCmThemeByName,
  getCmThemeNames
} from './composites/code-editor'
export {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  useFormField
} from './composites/form'
// Tooltip variants
export { HelpTooltip, type IconTooltipProps, InfoTooltip, WarnTooltip } from './composites/icon-tooltips'
// ImageToolButton
export { default as ImageToolButton } from './composites/image-tool-button'
// Markdown
export * from './composites/markdown'
// ImagePreview
export {
  DEFAULT_IMAGE_PREVIEW_LABELS,
  type ImagePreviewAction,
  type ImagePreviewActionContext,
  ImagePreviewContextMenu,
  type ImagePreviewContextMenuProps,
  ImagePreviewDialog,
  type ImagePreviewDialogProps,
  ImagePreviewImage,
  type ImagePreviewImageProps,
  type ImagePreviewItem,
  type ImagePreviewLabels,
  ImagePreviewToolbar,
  type ImagePreviewToolbarProps,
  type ImagePreviewTransform,
  type ImagePreviewTransformControls,
  type ImagePreviewTransformOptions,
  type ImagePreviewTransformUpdate,
  ImagePreviewTrigger,
  type ImagePreviewTriggerProps,
  ImagePreviewViewport,
  type ImagePreviewViewportProps,
  useImagePreviewTransform
} from './composites/image-preview'
// MenuList
export type { MenuDividerProps, MenuItemProps, MenuListProps } from './composites/menu-list'
export { MenuDivider, MenuItem, menuItemVariants, MenuList } from './composites/menu-list'
// PageHeader
export { PageHeader, type PageHeaderProps } from './composites/page-header'
// ReorderableList
export { ReorderableList, type ReorderableListProps } from './composites/reorderable-list'
// Sortable
export {
  CompositeInput,
  type CompositeInputProps,
  type SelectGroup as CompositeInputSelectGroup,
  type SelectItem as CompositeInputSelectItem
} from './composites/composite-input'
export {
  BUTTON_HANDLE_DRAG_SENSORS,
  DragDropRoot,
  type DragDropRootProps,
  Sortable,
  type SortableAccessibility,
  type SortableDragHandleProps,
  type SortableItemId
} from './composites/sortable'
// TreeView
export {
  type DragPosition,
  flattenTree,
  type FlatTreeItem,
  type RenderRowArgs,
  type RenderRowFn,
  type TreeDragHandleProps,
  type TreeListSlotArgs,
  type TreeNodeAdapter,
  TreeView,
  type TreeViewProps,
  useExpandedState,
  useSelectionState,
  useTreeDragAndDrop
} from './composites/tree-view'

/* Shadcn Primitive Components */
export * from './primitives/accordion'
export * from './primitives/alert'
export * from './primitives/badge'
export * from './primitives/breadcrumb'
export * from './primitives/button'
export * from './primitives/button-group'
export * from './primitives/calendar'
export * from './primitives/checkbox'
export * from './primitives/combobox'
export * from './primitives/command'
export * from './primitives/context-menu'
export * from './primitives/control-row'
export * from './primitives/dialog'
export * from './primitives/drawer'
export * from './primitives/dropdown-menu'
export * from './primitives/field'
export * from './primitives/floating-surface'
export * from './primitives/hover-card'
export * from './primitives/icon'
export * from './primitives/input'
export * from './primitives/input-group'
export * from './primitives/input-number'
export * from './primitives/item'
export * from './primitives/kbd'
export * from './primitives/label'
export * from './primitives/pagination'
export * from './primitives/popover'
export * from './primitives/radio-group'
export * from './primitives/resizable'
export { ScrollArea } from './primitives/scroll-area'
export * from './primitives/segmented-control'
export * from './primitives/select'
export * from './primitives/separator'
export * from './primitives/shadcn-io/dropzone'
export * from './primitives/skeleton'
export * from './primitives/slider'
export * from './primitives/table'
export * from './primitives/tabs'
export * as Textarea from './primitives/textarea'
export * from './primitives/toast'
export * from './primitives/toggle-group'
export * from './primitives/tree-select'
