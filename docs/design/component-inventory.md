# Component reference

[Decisions by surface](component-audit.md) · [Public API](#public-components) · [Compositions](#product-compositions) · [Supporting API](#supporting-api) · [Private names](#private-names)

Generated from [@aboiteau/ui](../../packages/ui/src/index.ts) 0.1.0 and the [CHS manifest](../../packages/ui/.chs-ui.json) 0.4.0. Regenerate with `node scripts/inventory-ui.mjs --write` or compare with `node scripts/inventory-ui.mjs --check` from the repository root after installing the locked dependencies.

**92 component files** include 88 vendored modules and 4 local modules. The public JavaScript entry exposes 322 component names and 18 hooks, variants and other values. TypeScript adds 64 named types, for 404 named exports in total. The only other package entry is [theme.css](../../packages/ui/src/styles/aboiteau.css).

| Highest observed use | Component files | Component names |
| --- | ---: | ---: |
| Direct | 29 | 75 |
| Composed | 4 | 13 |
| Gallery | 59 | 197 |
| Tests | 0 | 0 |
| Unseen | 0 | 37 |

Product code reaches **88 names across 33 files**. The [gallery](../../web/ui-kit.tsx) reaches 279 names including 82 also in product code. Coverage here means a reachable value reference. A conditional child may never appear in a particular session.

Product components with no gallery reference — `InkField`, `SecretInput`, `Dial`, `InputGroupText`, `InputGroupTextarea`, `SidebarTrigger`.

## Public components

A family is one TSX source file. Each named export, including triggers, providers and other parts, appears once in the first matching column. Direct means a referenced value in reachable product web code. Composed means reachable inside the package only. Gallery and Tests exclude prior columns. Unseen means no such reference was found. File totals use the highest status of any public component in each file.

Links open the component implementation and prop definitions. Local files are marked ★. Shared brand assets and helpers appear under [Supporting API](#supporting-api).

### Brand and status

| File | Direct | Composed | Gallery | Tests | Unseen |
| --- | --- | --- | --- | --- | --- |
| [brand](../../packages/ui/src/components/brand.tsx) ★ | `BrandLockup`, `InkField`, `Logo` | – | – | – | – |
| [status](../../packages/ui/src/components/status.tsx) ★ | `Status` | – | – | – | – |

### Foundation

| File | Direct | Composed | Gallery | Tests | Unseen |
| --- | --- | --- | --- | --- | --- |
| [i18n](../../packages/ui/src/components/ui/i18n.tsx) | – | – | `UiI18nProvider` | – | – |
| [direction](../../packages/ui/src/components/ui/direction.tsx) | – | – | `Direction` | – | – |
| [typography](../../packages/ui/src/components/ui/typography.tsx) | `Typography` | – | – | – | – |

### Layout and page structure

| File | Direct | Composed | Gallery | Tests | Unseen |
| --- | --- | --- | --- | --- | --- |
| [app-shell](../../packages/ui/src/components/ui/app-shell.tsx) | – | – | `AppShell` | – | – |
| [page-header](../../packages/ui/src/components/ui/page-header.tsx) | – | – | `PageHeader` | – | – |
| [page-section](../../packages/ui/src/components/ui/page-section.tsx) | – | – | `PageSection` | – | – |
| [aspect-ratio](../../packages/ui/src/components/ui/aspect-ratio.tsx) | – | – | `AspectRatio` | – | – |
| [separator](../../packages/ui/src/components/ui/separator.tsx) | – | – | `Separator` | – | – |
| [scroll-area](../../packages/ui/src/components/ui/scroll-area.tsx) | – | – | `ScrollArea` | – | – |
| [resizable](../../packages/ui/src/components/ui/resizable.tsx) | – | – | `ResizableHandle`, `ResizablePanel`, `ResizablePanelGroup` | – | – |
| [marker](../../packages/ui/src/components/ui/marker.tsx) | – | – | `Marker` | – | – |

### Actions

| File | Direct | Composed | Gallery | Tests | Unseen |
| --- | --- | --- | --- | --- | --- |
| [button](../../packages/ui/src/components/ui/button.tsx) | `Button`, `LinkButton` | – | – | – | – |
| [button-group](../../packages/ui/src/components/ui/button-group.tsx) | – | – | `ButtonGroup` | – | `ButtonGroupSeparator`, `ButtonGroupText` |
| [toggle](../../packages/ui/src/components/ui/toggle.tsx) | – | – | `Toggle` | – | – |
| [toggle-group](../../packages/ui/src/components/ui/toggle-group.tsx) | – | – | `ToggleGroup`, `ToggleGroupItem` | – | – |
| [toolbar](../../packages/ui/src/components/ui/toolbar.tsx) | `Toolbar` | – | – | – | – |
| [save-bar](../../packages/ui/src/components/ui/save-bar.tsx) | – | – | `SaveBar` | – | – |
| [bulk-action-bar](../../packages/ui/src/components/ui/bulk-action-bar.tsx) | – | – | `BulkActionBar` | – | – |
| [list-item-actions](../../packages/ui/src/components/ui/list-item-actions.tsx) | – | – | `ListItemActions` | – | – |

### Forms and inputs

| File | Direct | Composed | Gallery | Tests | Unseen |
| --- | --- | --- | --- | --- | --- |
| [input](../../packages/ui/src/components/ui/input.tsx) | `Input` | – | – | – | – |
| [secret-input](../../packages/ui/src/components/secret-input.tsx) ★ | `SecretInput` | – | – | – | – |
| [textarea](../../packages/ui/src/components/ui/textarea.tsx) | `Textarea` | – | – | – | – |
| [native-select](../../packages/ui/src/components/ui/native-select.tsx) | `NativeSelect` | – | – | – | – |
| [label](../../packages/ui/src/components/ui/label.tsx) | – | `Label` | – | – | – |
| [checkbox](../../packages/ui/src/components/ui/checkbox.tsx) | `Checkbox` | – | – | – | – |
| [switch](../../packages/ui/src/components/ui/switch.tsx) | – | – | `Switch` | – | – |
| [radio-group](../../packages/ui/src/components/ui/radio-group.tsx) | `RadioGroup`, `RadioGroupItem` | – | – | – | – |
| [slider](../../packages/ui/src/components/ui/slider.tsx) | – | – | `Slider` | – | – |
| [dial](../../packages/ui/src/components/dial.tsx) ★ | `Dial` | – | – | – | – |
| [input-otp](../../packages/ui/src/components/ui/input-otp.tsx) | – | – | `InputOTP`, `InputOTPGroup`, `InputOTPSlot`, `InputOTPSeparator` | – | – |
| [field](../../packages/ui/src/components/ui/field.tsx) | `Field`, `FieldDescription`, `FieldError`, `FieldLabel` | – | – | – | `FieldContent`, `FieldGroup`, `FieldLegend`, `FieldSeparator`, `FieldSet`, `FieldTitle` |
| [input-group](../../packages/ui/src/components/ui/input-group.tsx) | `InputGroup`, `InputGroupAddon`, `InputGroupButton`, `InputGroupText`, `InputGroupTextarea` | `InputGroupInput` | – | – | – |
| [search-field](../../packages/ui/src/components/ui/search-field.tsx) | – | – | `SearchField` | – | – |
| [password-field](../../packages/ui/src/components/ui/password-field.tsx) | – | – | `PasswordField` | – | – |
| [number-field](../../packages/ui/src/components/ui/number-field.tsx) | – | – | `NumberField` | – | – |
| [tag-input](../../packages/ui/src/components/ui/tag-input.tsx) | – | – | `TagInput` | – | – |
| [file-upload](../../packages/ui/src/components/ui/file-upload.tsx) | – | – | `FileUpload` | – | – |
| [repeatable-field](../../packages/ui/src/components/ui/repeatable-field.tsx) | – | – | `RepeatableField` | – | – |
| [selection-picker](../../packages/ui/src/components/ui/selection-picker.tsx) | – | – | `SelectionPicker` | – | – |
| [ordered-selection](../../packages/ui/src/components/ui/ordered-selection.tsx) | – | – | `OrderedSelection` | – | – |
| [error-summary](../../packages/ui/src/components/ui/error-summary.tsx) | – | – | `ErrorSummary` | – | – |
| [filter-bar](../../packages/ui/src/components/ui/filter-bar.tsx) | – | – | `FilterBar` | – | – |
| [questionnaire](../../packages/ui/src/components/ui/questionnaire.tsx) | – | – | `Questionnaire` | – | – |
| [select](../../packages/ui/src/components/ui/select.tsx) | – | – | `Select`, `SelectContent`, `SelectGroup`, `SelectItem`, `SelectList`, `SelectPopover`, `SelectTrigger`, `SelectValue` | – | `SelectEmpty`, `SelectInput`, `SelectLabel`, `SelectSeparator` |
| [combobox](../../packages/ui/src/components/ui/combobox.tsx) | `Combobox`, `ComboboxContent`, `ComboboxEmpty`, `ComboboxInput`, `ComboboxItem`, `ComboboxList` | – | `ComboboxGroup`, `ComboboxLabel` | – | `ComboboxChip`, `ComboboxChipList`, `ComboboxChips`, `ComboboxChipsInput`, `ComboboxCollection`, `ComboboxSeparator`, `ComboboxTrigger`, `ComboboxValue` |
| [calendar](../../packages/ui/src/components/ui/calendar.tsx) | – | – | `Calendar`, `RangeCalendar` | – | – |
| [date-picker](../../packages/ui/src/components/ui/date-picker.tsx) | – | – | `DatePicker`, `DateRangePicker`, `DateField`, `TimeField` | – | – |

### Navigation

| File | Direct | Composed | Gallery | Tests | Unseen |
| --- | --- | --- | --- | --- | --- |
| [breadcrumb](../../packages/ui/src/components/ui/breadcrumb.tsx) | – | – | `Breadcrumb`, `BreadcrumbEllipsis`, `BreadcrumbItem`, `BreadcrumbLink`, `BreadcrumbList`, `BreadcrumbPage` | – | – |
| [pagination](../../packages/ui/src/components/ui/pagination.tsx) | – | – | `Pagination`, `PaginationContent`, `PaginationEllipsis`, `PaginationItem`, `PaginationLink`, `PaginationNext`, `PaginationPrevious` | – | – |
| [tabs](../../packages/ui/src/components/ui/tabs.tsx) | – | – | `Tabs`, `TabsContent`, `TabsList`, `TabsTrigger` | – | – |
| [navigation-menu](../../packages/ui/src/components/ui/navigation-menu.tsx) | – | – | `NavigationMenu`, `NavigationMenuContent`, `NavigationMenuItem`, `NavigationMenuLink`, `NavigationMenuList`, `NavigationMenuTrigger` | – | – |
| [menubar](../../packages/ui/src/components/ui/menubar.tsx) | – | – | `Menubar`, `MenubarContent`, `MenubarItem`, `MenubarMenu`, `MenubarSeparator`, `MenubarTrigger` | – | `MenubarGroup`, `MenubarSub`, `MenubarSubTrigger` |
| [sidebar](../../packages/ui/src/components/ui/sidebar.tsx) | `Sidebar`, `SidebarContent`, `SidebarFooter`, `SidebarHeader`, `SidebarMenu`, `SidebarMenuButton`, `SidebarMenuItem`, `SidebarProvider`, `SidebarTrigger` | – | `SidebarGroup`, `SidebarGroupContent`, `SidebarGroupLabel`, `SidebarInput`, `SidebarMenuBadge`, `SidebarMenuSub`, `SidebarMenuSubButton`, `SidebarMenuSubItem`, `SidebarSeparator` | – | `SidebarGroupAction`, `SidebarInset`, `SidebarMenuAction`, `SidebarMenuSkeleton`, `SidebarRail` |

### Overlays and menus

| File | Direct | Composed | Gallery | Tests | Unseen |
| --- | --- | --- | --- | --- | --- |
| [dialog](../../packages/ui/src/components/ui/dialog.tsx) | `Dialog`, `DialogDescription`, `DialogHeader`, `DialogTitle`, `DialogTrigger` | `DialogClose`, `DialogOverlay` | `DialogFooter` | – | – |
| [alert-dialog](../../packages/ui/src/components/ui/alert-dialog.tsx) | `AlertDialog`, `AlertDialogCancel`, `AlertDialogDescription`, `AlertDialogFooter`, `AlertDialogHeader`, `AlertDialogTitle` | `AlertDialogOverlay` | `AlertDialogAction`, `AlertDialogTrigger` | – | `AlertDialogContent`, `AlertDialogMedia` |
| [sheet](../../packages/ui/src/components/ui/sheet.tsx) | – | `Sheet`, `SheetClose`, `SheetDescription`, `SheetHeader`, `SheetTitle` | `SheetContent`, `SheetFooter`, `SheetTrigger` | – | – |
| [drawer](../../packages/ui/src/components/ui/drawer.tsx) | – | – | `Drawer`, `DrawerClose`, `DrawerContent`, `DrawerDescription`, `DrawerFooter`, `DrawerHeader`, `DrawerOverlay`, `DrawerPortal`, `DrawerSwipeHandle`, `DrawerTitle`, `DrawerTrigger` | – | – |
| [popover](../../packages/ui/src/components/ui/popover.tsx) | `Popover`, `PopoverTrigger` | – | `PopoverDescription`, `PopoverHeader`, `PopoverTitle` | – | – |
| [tooltip](../../packages/ui/src/components/ui/tooltip.tsx) | – | `Tooltip`, `TooltipTrigger` | – | – | – |
| [hover-card](../../packages/ui/src/components/ui/hover-card.tsx) | – | – | `HoverCard`, `HoverCardContent`, `HoverCardTrigger` | – | – |
| [dropdown-menu](../../packages/ui/src/components/ui/dropdown-menu.tsx) | – | – | `DropdownMenu`, `DropdownMenuGroup`, `DropdownMenuItem`, `DropdownMenuLabel`, `DropdownMenuSeparator`, `DropdownMenuShortcut`, `DropdownMenuSub`, `DropdownMenuSubContent`, `DropdownMenuSubTrigger`, `DropdownMenuTrigger` | – | – |
| [context-menu](../../packages/ui/src/components/ui/context-menu.tsx) | – | – | `ContextMenu`, `ContextMenuGroup`, `ContextMenuItem`, `ContextMenuLabel`, `ContextMenuSeparator`, `ContextMenuShortcut`, `ContextMenuTrigger` | – | `ContextMenuSub`, `ContextMenuSubContent`, `ContextMenuSubTrigger` |
| [command](../../packages/ui/src/components/ui/command.tsx) | – | – | `Command`, `CommandDialog`, `CommandEmpty`, `CommandGroup`, `CommandInput`, `CommandItem`, `CommandList`, `CommandSeparator`, `CommandShortcut` | – | – |

### Data display

| File | Direct | Composed | Gallery | Tests | Unseen |
| --- | --- | --- | --- | --- | --- |
| [card](../../packages/ui/src/components/ui/card.tsx) | – | – | `Card`, `CardAction`, `CardContent`, `CardDescription`, `CardFooter`, `CardHeader`, `CardTitle` | – | – |
| [alert](../../packages/ui/src/components/ui/alert.tsx) | `Alert`, `AlertDescription`, `AlertTitle` | – | – | – | `AlertAction` |
| [badge](../../packages/ui/src/components/ui/badge.tsx) | – | `Badge` | – | – | – |
| [status-badge](../../packages/ui/src/components/ui/status-badge.tsx) | – | – | `StatusBadge` | – | – |
| [avatar](../../packages/ui/src/components/ui/avatar.tsx) | – | – | `Avatar`, `AvatarBadge`, `AvatarFallback`, `AvatarGroup`, `AvatarGroupCount` | – | `AvatarImage` |
| [skeleton](../../packages/ui/src/components/ui/skeleton.tsx) | – | – | `Skeleton` | – | – |
| [spinner](../../packages/ui/src/components/ui/spinner.tsx) | `Spinner` | – | – | – | – |
| [empty](../../packages/ui/src/components/ui/empty.tsx) | `Empty`, `EmptyDescription`, `EmptyHeader`, `EmptyMedia`, `EmptyTitle` | – | `EmptyContent` | – | – |
| [metric-card](../../packages/ui/src/components/ui/metric-card.tsx) | – | – | `MetricCard` | – | – |
| [description-list](../../packages/ui/src/components/ui/description-list.tsx) | `DescriptionList`, `DescriptionDetails`, `DescriptionItem`, `DescriptionTerm` | – | – | – | – |
| [item](../../packages/ui/src/components/ui/item.tsx) | – | – | `Item`, `ItemActions`, `ItemContent`, `ItemDescription`, `ItemGroup`, `ItemMedia`, `ItemSeparator`, `ItemTitle` | – | `ItemFooter`, `ItemHeader` |
| [kbd](../../packages/ui/src/components/ui/kbd.tsx) | `Kbd` | – | `KbdGroup` | – | – |
| [table](../../packages/ui/src/components/ui/table.tsx) | – | – | `Table`, `TableBody`, `TableCaption`, `TableCell`, `TableFooter`, `TableHead`, `TableHeader`, `TableRow` | – | – |
| [data-table](../../packages/ui/src/components/ui/data-table.tsx) | – | – | `DataTable`, `DataTablePagination` | – | – |
| [chart](../../packages/ui/src/components/ui/chart.tsx) | – | – | `ChartContainer`, `ChartLegend`, `ChartLegendContent`, `ChartStyle`, `ChartTooltip`, `ChartTooltipContent` | – | – |
| [carousel](../../packages/ui/src/components/ui/carousel.tsx) | – | – | `Carousel`, `CarouselContent`, `CarouselItem`, `CarouselNext`, `CarouselPrevious` | – | – |
| [progress](../../packages/ui/src/components/ui/progress.tsx) | – | – | `Progress`, `ProgressIndicator`, `ProgressLabel`, `ProgressTrack`, `ProgressValue` | – | – |
| [accordion](../../packages/ui/src/components/ui/accordion.tsx) | `Accordion`, `AccordionContent`, `AccordionItem`, `AccordionTrigger` | – | – | – | – |
| [collapsible](../../packages/ui/src/components/ui/collapsible.tsx) | – | – | `Collapsible`, `CollapsibleContent`, `CollapsibleTrigger` | – | – |
| [checklist](../../packages/ui/src/components/ui/checklist.tsx) | – | – | `Checklist` | – | – |
| [code-block](../../packages/ui/src/components/ui/code-block.tsx) | `CodeBlock` | – | – | – | – |
| [trace](../../packages/ui/src/components/ui/trace.tsx) | – | – | `Trace` | – | – |
| [attachment](../../packages/ui/src/components/ui/attachment.tsx) | – | – | `Attachment` | – | – |
| [bubble](../../packages/ui/src/components/ui/bubble.tsx) | `Bubble` | – | – | – | – |
| [message](../../packages/ui/src/components/ui/message.tsx) | `Message` | – | – | – | – |
| [message-scroller](../../packages/ui/src/components/ui/message-scroller.tsx) | `MessageScroller` | – | – | – | – |
| [sonner](../../packages/ui/src/components/ui/sonner.tsx) | – | – | `Toaster` | – | – |

## Product compositions

A shared wrapper is counted where it is defined. Work and Chat share a bundle. Source locations identify the implementation that references a kit component, without assigning it to every route that imports that file.

| Indirect component | Kit caller |
| --- | --- |
| `Label` | [FieldLabel](../../packages/ui/src/components/ui/field.tsx) |
| `InputGroupInput` | [ComboboxInput](../../packages/ui/src/components/ui/combobox.tsx) |
| `DialogClose` | [Dialog](../../packages/ui/src/components/ui/dialog.tsx) |
| `DialogOverlay` | [Dialog](../../packages/ui/src/components/ui/dialog.tsx) |
| `AlertDialogOverlay` | [AlertDialog](../../packages/ui/src/components/ui/alert-dialog.tsx) |
| `Sheet` | [Sidebar](../../packages/ui/src/components/ui/sidebar.tsx) |
| `SheetClose` | [Sheet](../../packages/ui/src/components/ui/sheet.tsx) |
| `SheetDescription` | [Sidebar](../../packages/ui/src/components/ui/sidebar.tsx) |
| `SheetHeader` | [Sidebar](../../packages/ui/src/components/ui/sidebar.tsx) |
| `SheetTitle` | [Sidebar](../../packages/ui/src/components/ui/sidebar.tsx) |
| `Tooltip` | [SidebarMenuButton](../../packages/ui/src/components/ui/sidebar.tsx) |
| `TooltipTrigger` | [SidebarMenuButton](../../packages/ui/src/components/ui/sidebar.tsx) |
| `Badge` | [Status](../../packages/ui/src/components/status.tsx) |

### Product source map

These named top-level views include internal React compositions. A dash in the last column means a file composes other views or native elements without directly referencing a public kit component.

| Source | Reachable views | Direct kit references |
| --- | --- | --- |
| [auth/reset-password.tsx](../../web/auth/reset-password.tsx) | `ResetPasswordPage`, `ResetPasswordView`, `AuthCard`, `Feedback`, `AuthSubmitForm`, `RequestResetView` | `Status`, `Button`, `LinkButton`, `Input`, `Field`, `FieldDescription`, `FieldLabel`, `Alert`, `AlertDescription`, `AlertTitle` |
| [auth/verify-email.tsx](../../web/auth/verify-email.tsx) | `VerifyEmailPage`, `VerifyEmailView`, `VerificationStatus` | `Status`, `Button`, `LinkButton`, `Alert`, `AlertDescription`, `AlertTitle` |
| [chat/app.tsx](../../web/chat/app.tsx) | `ChatWorkspace`, `ChatContent`, `HistoryList`, `AgentMenu` | `Typography`, `Button`, `LinkButton`, `Toolbar`, `Sidebar`, `SidebarContent`, `SidebarFooter`, `SidebarHeader`, `SidebarMenu`, `SidebarMenuButton`, `SidebarMenuItem`, `SidebarProvider`, `SidebarTrigger`, `Popover`, `PopoverTrigger`, `Alert`, `AlertDescription`, `Spinner`, `Empty`, `EmptyDescription` |
| [chat/composer.tsx](../../web/chat/composer.tsx) | `ChatInput` | `InputGroup`, `InputGroupAddon`, `InputGroupButton`, `InputGroupText`, `InputGroupTextarea`, `Alert`, `AlertDescription`, `Kbd` |
| [chat/message.tsx](../../web/chat/message.tsx) | `ChatMessage`, `BlockView`, `CopyText` | `Typography`, `Button`, `CodeBlock` |
| [chat/questions.tsx](../../web/chat/questions.tsx) | `Attention` | `Button`, `Alert`, `AlertDescription` |
| [chat/thread.tsx](../../web/chat/thread.tsx) | `ChatThread`, `ThreadBody`, `Exchange`, `Prompt`, `Loading`, `Reply`, `EmptyReply`, `ThreadStart`, `Welcome`, `ActiveControls` | `Logo`, `Status`, `Typography`, `Button`, `LinkButton`, `Alert`, `AlertDescription`, `Spinner`, `Empty`, `EmptyDescription`, `EmptyHeader`, `EmptyMedia`, `EmptyTitle`, `Bubble`, `Message`, `MessageScroller` |
| [home.tsx](../../web/home.tsx) | `MarketingPage`, `MarketingHero`, `BranchExample`, `TaskWorkflow`, `Controls`, `Harness` | `InkField`, `Status`, `LinkButton` |
| [objective/goal-dialog.tsx](../../web/objective/goal-dialog.tsx) | `GoalLauncher`, `GoalDialog`, `Content`, `Current`, `Resume`, `DraftEditor`, `Actions`, `DraftActions` | `Button`, `Input`, `Field`, `FieldLabel`, `Dialog`, `DialogDescription`, `DialogHeader`, `DialogTitle` |
| [objective/goal-response-view.tsx](../../web/objective/goal-response-view.tsx) | `GoalResponse`, `ReadResponse`, `Receipt`, `Cost`, `Decision`, `ResponseStatus`, `Offer`, `ConfirmRequest` | `Status`, `Button`, `Textarea`, `RadioGroup`, `RadioGroupItem`, `Field`, `FieldLabel` |
| [objective/goal-view.tsx](../../web/objective/goal-view.tsx) | `Summary`, `SavedGoal`, `LinkRow`, `Evidence`, `GoalFields`, `Decisions` | `Status`, `Button`, `Input`, `Textarea`, `Field`, `FieldDescription`, `FieldLabel` |
| [objective/panel.tsx](../../web/objective/panel.tsx) | `ObjectivePanel`, `ReviewContents`, `SnapshotHeader`, `Instructions` | `Button`, `Dialog`, `DialogDescription`, `DialogHeader`, `DialogTitle`, `DialogTrigger` |
| [objective/report.tsx](../../web/objective/report.tsx) | `Report`, `Scope`, `Worker`, `Facts`, `Integration`, `Revision`, `Recovery`, `ExecutionRecovery` | `Status` |
| [onboarding/app.tsx](../../web/onboarding/app.tsx) | `SetupAction` | `Button` |
| [settings/agent-name.tsx](../../web/settings/agent-name.tsx) | `AgentName`, `NamePanel`, `NameAccess`, `Rename` | `Button`, `Input`, `Field`, `FieldDescription`, `FieldLabel` |
| [settings/app.tsx](../../web/settings/app.tsx) | `SettingsApp`, `Preferences`, `Section`, `Account`, `ManagedPreferences`, `Editor`, `SectionLinks`, `Progress`, `SaveFooter` | `Status`, `Button`, `Input`, `Checkbox`, `Field`, `FieldDescription`, `FieldLabel` |
| [settings/automations.tsx](../../web/settings/automations.tsx) | `AgentAutomations`, `AutomationPanel`, `ManagementActions`, `ScheduleList`, `SourcePanel`, `SourceChooser`, `ScheduleRow`, `ScheduleActions`, `ConfirmRemove`, `ScheduleButtons` | `Button`, `Input`, `NativeSelect`, `Field`, `FieldLabel` |
| [settings/destination-test.tsx](../../web/settings/destination-test.tsx) | `DestinationTest`, `Outcome` | `Status`, `Input`, `Field`, `FieldDescription`, `FieldLabel` |
| [settings/github-panel.tsx](../../web/settings/github-panel.tsx) | `GithubPanel`, `Panel`, `SavedStatus`, `AppStatus`, `Controls`, `Disconnect`, `Connect`, `AppInstructions`, `TokenField`, `Actions`, `ConnectActions` | `Status`, `Button`, `Input`, `SecretInput`, `Field`, `FieldDescription`, `FieldLabel` |
| [settings/internet.tsx](../../web/settings/internet.tsx) | `InternetAccess`, `InternetEditor`, `Restrictions`, `InternetOptions`, `NetworkImpact`, `HostPatterns` | `Status`, `Textarea`, `Field`, `FieldDescription`, `FieldError`, `FieldLabel` |
| [settings/invitation-page.tsx](../../web/settings/invitation-page.tsx) | `InvitationPage`, `InvitationContent`, `Expired`, `ReviewInvite`, `Joined`, `InvitationFailure` | `Status`, `Button`, `LinkButton` |
| [settings/model-choice.tsx](../../web/settings/model-choice.tsx) | `ModelChoice`, `ModelSearch` | `Button`, `Dial`, `Field`, `FieldDescription`, `FieldLabel`, `Combobox`, `ComboboxContent`, `ComboboxEmpty`, `ComboboxInput`, `ComboboxItem`, `ComboboxList` |
| [settings/name-suggestions.tsx](../../web/settings/name-suggestions.tsx) | `NameSuggestions`, `Settings`, `Models`, `Request`, `Preview` | `Button`, `Input`, `NativeSelect`, `Field`, `FieldDescription`, `FieldLabel` |
| [settings/openai-channel-form.tsx](../../web/settings/openai-channel-form.tsx) | `KeyForm`, `KeyMode` | `Button`, `Input`, `Checkbox`, `Field`, `FieldDescription`, `FieldLabel` |
| [settings/openai-channel-keys.tsx](../../web/settings/openai-channel-keys.tsx) | `NewSecret`, `Connection`, `RequestExample`, `ActiveKeys` | `Status`, `Button`, `Input`, `Field`, `FieldLabel` |
| [settings/openai-channel.tsx](../../web/settings/openai-channel.tsx) | `OpenAIChannel`, `KeyManager`, `Editor`, `Access` | `Button` |
| [settings/policy.tsx](../../web/settings/policy.tsx) | `Policy`, `Protections`, `Patterns`, `CommandList` | `Status`, `Button`, `Input`, `Textarea`, `Field`, `FieldDescription`, `FieldLabel` |
| [settings/preferences.tsx](../../web/settings/preferences.tsx) | `AgentPage`, `Welcome`, `AccountGate`, `LoadPreferences`, `RepositoryChoice`, `ReloadChanges`, `SaveIssue` | `Status`, `Button`, `Input`, `Field`, `FieldDescription`, `FieldError`, `FieldLabel`, `Alert`, `AlertDescription`, `AlertTitle` |
| [settings/providers.tsx](../../web/settings/providers.tsx) | `Providers`, `ScopeNote`, `Editor`, `Secret`, `Connections`, `ProviderMethods`, `Picker` | `Status`, `Button`, `SecretInput`, `NativeSelect`, `Field`, `FieldLabel` |
| [settings/schedule-editor.tsx](../../web/settings/schedule-editor.tsx) | `ScheduleEditor` | `Button`, `Checkbox` |
| [settings/slack-access.tsx](../../web/settings/slack-access.tsx) | `SlackAccess`, `PolicyEditor`, `Constraints`, `Summary`, `Audience`, `Edit`, `Review` | `Button`, `Checkbox` |
| [settings/slack-editor.tsx](../../web/settings/slack-editor.tsx) | `SlackEditor`, `AccessMode`, `Members`, `Conversations`, `ChannelList` | `Button`, `Input`, `Checkbox`, `Field`, `FieldDescription`, `FieldError`, `FieldLabel` |
| [settings/team-access.tsx](../../web/settings/team-access.tsx) | `InvitationAccess`, `YourAccess`, `RoleChange` | `Status`, `DescriptionList`, `DescriptionDetails`, `DescriptionItem`, `DescriptionTerm` |
| [settings/team-directory.tsx](../../web/settings/team-directory.tsx) | `ConfirmChange`, `Effect`, `Directory`, `Person` | `Status`, `Button`, `AlertDialog`, `AlertDialogCancel`, `AlertDialogDescription`, `AlertDialogFooter`, `AlertDialogHeader`, `AlertDialogTitle` |
| [settings/webhook-details.tsx](../../web/settings/webhook-details.tsx) | `HookEndpoint`, `Copy`, `HookSecret`, `HookHistory`, `Delivery` | `Button`, `Input`, `SecretInput`, `Field`, `FieldLabel` |
| [settings/webhook-editor.tsx](../../web/settings/webhook-editor.tsx) | `WebhookEditor`, `HookBody`, `ConfirmChange`, `HookForm`, `TestHook` | `Button`, `Input`, `Checkbox`, `Field`, `FieldLabel` |
| [settings/workspace-team.tsx](../../web/settings/workspace-team.tsx) | `WorkspaceTeamPanel`, `People`, `CopyLink`, `PeopleGate`, `InviteForm` | `Button`, `Input`, `NativeSelect`, `Field`, `FieldLabel` |
| [shared/agent-switcher.tsx](../../web/shared/agent-switcher.tsx) | `AgentSwitcher`, `CurrentAgent`, `ManageAgent`, `SwitchControl` | `Status`, `Button`, `NativeSelect`, `Field`, `FieldLabel` |
| [shared/site-header.tsx](../../web/shared/site-header.tsx) | `SiteHeader`, `SiteHeaderView`, `AccountMenu`, `SiteFooter` | `BrandLockup` |
| [shared/token-form.tsx](../../web/shared/token-form.tsx) | `AuthForm`, `AuthFormView`, `AuthFeedback`, `AuthFieldsView`, `AuthField`, `AuthAlternatives` | `Button`, `Input`, `Field`, `FieldDescription`, `FieldLabel`, `Alert`, `AlertDescription`, `AlertTitle` |
| [shared/workspace-picker.tsx](../../web/shared/workspace-picker.tsx) | `WorkspaceIdentity`, `WorkspacePicker` | `NativeSelect`, `Field`, `FieldLabel` |
| [workspace.tsx](../../web/workspace.tsx) | `WorkspaceEntry` | – |
| [workspace/app.tsx](../../web/workspace/app.tsx) | `WorkspaceApp`, `WorkspaceSession`, `SignedInWorkspace`, `ConnectedRow`, `OverviewStatus`, `BranchRecovery`, `RecoverRequests`, `ConversationsSection`, `ConversationList`, `UsageSection` | `Status`, `Button`, `LinkButton`, `Input`, `Field`, `FieldLabel`, `Alert`, `AlertDescription`, `AlertTitle` |
| [workspace/automation-settings.tsx](../../web/workspace/automation-settings.tsx) | `PreviewTimes`, `ScheduleTime`, `ScheduleSummary` | `Status` |
| [workspace/question-card.tsx](../../web/workspace/question-card.tsx) | `QuestionCard`, `PermissionQuestion`, `DecisionScope`, `FormQuestion` | `Button`, `Textarea` |
| [workspace/question-field.tsx](../../web/workspace/question-field.tsx) | `QuestionFieldInput`, `MultiField`, `FieldDescription`, `ChoiceField`, `NumberField`, `FieldFrame`, `SecretField`, `TextField` | `SecretInput` |
| [workspace/schedule-fields.tsx](../../web/workspace/schedule-fields.tsx) | `ScheduleFields`, `Pattern`, `Days` | `Input`, `NativeSelect`, `Checkbox`, `Field`, `FieldLabel` |
| [workspace/work-automation-editor.tsx](../../web/workspace/work-automation-editor.tsx) | `WorkAutomationEditor`, `MissedRunPolicyField` | `Button`, `Textarea`, `Field`, `FieldLabel` |
| [workspace/work-automation.tsx](../../web/workspace/work-automation.tsx) | `WorkAutomation`, `AutomationPanel`, `AutomationBody`, `AutomationLoadError`, `AutomationSettings`, `SavedSchedule`, `AutomationNotice`, `RunHistory`, `TurnHistoryAction` | `Status`, `Button`, `LinkButton`, `FieldError` |
| [workspace/work-branch-form.tsx](../../web/workspace/work-branch-form.tsx) | `BranchSummary`, `BranchForm` | `Status`, `Button`, `Input`, `Field`, `FieldDescription`, `FieldError`, `FieldLabel` |
| [workspace/work-composer.tsx](../../web/workspace/work-composer.tsx) | `WorkComposer`, `WorkSubmitActions` | `Button`, `FieldError` |
| [workspace/work-github-ci.tsx](../../web/workspace/work-github-ci.tsx) | `WorkGitHubCI`, `GitHubRefreshFeedback`, `CurrentGitHubEvidence`, `GitHubObservation`, `GitHubRun`, `GitHubHistory` | `Status`, `Button` |
| [workspace/work-github-review-preview.tsx](../../web/workspace/work-github-review-preview.tsx) | `WorkGitHubReviewPreview` | `Button`, `Input`, `Textarea`, `Field`, `FieldLabel` |
| [workspace/work-order-fields.tsx](../../web/workspace/work-order-fields.tsx) | `WorkRequestFields`, `WorkOrderFields` | `Textarea`, `Field`, `FieldLabel` |
| [workspace/work-order-review.tsx](../../web/workspace/work-order-review.tsx) | `WorkOrderReview`, `WorkOrderResult`, `WorkOrderFacts` | `Field`, `FieldDescription`, `FieldLabel` |
| [workspace/work-panel.tsx](../../web/workspace/work-panel.tsx) | `WorkPanel`, `WorkAttentionSection`, `WorkAttention`, `FreshWorkRepository`, `RecentTurns`, `WorkspaceTools`, `WorkSourceRecovery`, `DownloadSource`, `BaseCommit`, `RestoreFailure`, `WorkDiagnostics`, `WorkSummary`, `ProgressSummary` | `Status`, `Button` |
| [workspace/work-publication.tsx](../../web/workspace/work-publication.tsx) | `WorkPublication`, `PublicationResult`, `PublicationControls`, `PublishSelection`, `SlackPublishCommand`, `PublicationFeedback`, `GithubAccessLink` | `Status`, `Button`, `LinkButton`, `Input`, `Field`, `FieldLabel` |
| [workspace/work-questions.tsx](../../web/workspace/work-questions.tsx) | `WorkQuestions`, `QuestionStatus` | `Button` |
| [workspace/work-readiness.tsx](../../web/workspace/work-readiness.tsx) | `WorkReadiness`, `InspectionStatus`, `RepositorySelection`, `InspectionFailure`, `InspectionSummary`, `InspectionDetails`, `Findings`, `Suggestions`, `RepositoryFacts`, `ProjectFacts` | `Status`, `Button` |
| [workspace/work-repository-binding.tsx](../../web/workspace/work-repository-binding.tsx) | `WorkRepositoryBinding`, `BranchContent`, `Recovery`, `FreshConversation` | `Button` |
| [workspace/work-review-changes.tsx](../../web/workspace/work-review-changes.tsx) | `WorkReviewChanges`, `InspectionItem`, `InspectionBody`, `ChangedFiles`, `ChangeGroup`, `Diff` | `Status`, `Button`, `Accordion`, `AccordionContent`, `AccordionItem`, `AccordionTrigger`, `CodeBlock` |
| [workspace/work-review-header.tsx](../../web/workspace/work-review-header.tsx) | `WorkReviewHeader`, `ReviewSummaryStatus` | `Button` |
| [workspace/work-review.tsx](../../web/workspace/work-review.tsx) | `WorkReview`, `ReviewBody`, `ReviewDetails`, `ReviewRepository`, `ReviewResults`, `CheckComparisons`, `CheckGroup`, `ReviewCheck`, `ReviewRestoreAction` | `Status`, `Button`, `FieldError` |
| [workspace/work-run-claim.tsx](../../web/workspace/work-run-claim.tsx) | `WorkRunClaim`, `ClaimPageBody`, `AuthorizedClaim`, `ClaimPreview`, `ResultText`, `ClaimFeedback`, `ClaimAction`, `UseDifferentAccount` | `Button`, `LinkButton` |
| [workspace/work-run-claimed-results.tsx](../../web/workspace/work-run-claimed-results.tsx) | `ClaimedWorkResults`, `ClaimedWorkResultsList` | `LinkButton` |
| [workspace/work-setup-evidence.tsx](../../web/workspace/work-setup-evidence.tsx) | `WorkSetupEvidence`, `SetupEvidenceGroup`, `SetupReceipt`, `SetupReceiptDetails`, `ProjectSetupFacts`, `FixtureSetupFacts` | `Status` |
| [workspace/work-slack-destination.tsx](../../web/workspace/work-slack-destination.tsx) | `WorkSlackDestination`, `DestinationCheck` | `Button` |
| [workspace/work-sync.tsx](../../web/workspace/work-sync.tsx) | `WorkSync` | `Button` |
| [workspace/work-turn-controls.tsx](../../web/workspace/work-turn-controls.tsx) | `WorkTurnControls` | `Button` |
| [workspace/work-turn-reply.tsx](../../web/workspace/work-turn-reply.tsx) | `WorkTurnReply`, `ReplyBody` | `Button` |
| [workspace/work-turns.tsx](../../web/workspace/work-turns.tsx) | `WorkTurns`, `WorkTurn` | `Status` |

## Supporting API

These exports are separate from the count of components. An arrow shows the local name followed by the public alias.

| Module | Runtime helpers and data | Types |
| --- | --- | --- |
| [brand.ts](../../packages/ui/src/brand.ts) | `brandColors` | `BrandAccent` |
| [components/dial.tsx](../../packages/ui/src/components/dial.tsx) | – | `DialProps` |
| [components/secret-input.tsx](../../packages/ui/src/components/secret-input.tsx) | – | `SecretInputProps` |
| [components/status.tsx](../../packages/ui/src/components/status.tsx) | – | `StatusTone` |
| [components/ui/alert.tsx](../../packages/ui/src/components/ui/alert.tsx) | `alertVariants` | – |
| [components/ui/app-shell.tsx](../../packages/ui/src/components/ui/app-shell.tsx) | – | `AppShellNavItem`, `AppShellNavLinkProps` |
| [components/ui/attachment.tsx](../../packages/ui/src/components/ui/attachment.tsx) | – | `AttachmentProps` |
| [components/ui/badge.tsx](../../packages/ui/src/components/ui/badge.tsx) | `badgeVariants` | – |
| [components/ui/bubble.tsx](../../packages/ui/src/components/ui/bubble.tsx) | – | `BubbleProps` |
| [components/ui/bulk-action-bar.tsx](../../packages/ui/src/components/ui/bulk-action-bar.tsx) | – | `BulkActionBarProps` |
| [components/ui/button-group.tsx](../../packages/ui/src/components/ui/button-group.tsx) | `buttonGroupVariants` | – |
| [components/ui/button.tsx](../../packages/ui/src/components/ui/button.tsx) | `buttonVariants` | – |
| [components/ui/carousel.tsx](../../packages/ui/src/components/ui/carousel.tsx) | `useCarousel` | `CarouselApi` |
| [components/ui/chart.tsx](../../packages/ui/src/components/ui/chart.tsx) | – | `ChartConfig` |
| [components/ui/checklist.tsx](../../packages/ui/src/components/ui/checklist.tsx) | – | `ChecklistItem`, `ChecklistItemStatus` |
| [components/ui/code-block.tsx](../../packages/ui/src/components/ui/code-block.tsx) | – | `CodeBlockProps` |
| [components/ui/combobox.tsx](../../packages/ui/src/components/ui/combobox.tsx) | `useComboboxAnchor` | – |
| [components/ui/data-table.tsx](../../packages/ui/src/components/ui/data-table.tsx) | – | `DataTableProps`, `DataTableColumn` |
| [components/ui/description-list.tsx](../../packages/ui/src/components/ui/description-list.tsx) | – | `DescriptionDetailsProps`, `DescriptionItemProps`, `DescriptionListProps`, `DescriptionTermProps` |
| [components/ui/dialog.tsx](../../packages/ui/src/components/ui/dialog.tsx) | – | `DialogPrimitiveProps`, `DialogTriggerPrimitiveProps` |
| [components/ui/direction.tsx](../../packages/ui/src/components/ui/direction.tsx) | – | `DirectionProps` |
| [components/ui/error-summary.tsx](../../packages/ui/src/components/ui/error-summary.tsx) | – | `ErrorSummaryProps`, `ErrorSummaryItem` |
| [components/ui/file-upload.tsx](../../packages/ui/src/components/ui/file-upload.tsx) | – | `FileUploadProps`, `FileUploadRejection`, `FileUploadRejectionReason` |
| [components/ui/filter-bar.tsx](../../packages/ui/src/components/ui/filter-bar.tsx) | – | `ActiveFilter`, `FilterBarProps` |
| [components/ui/i18n.tsx](../../packages/ui/src/components/ui/i18n.tsx) | `defaultUiMessages`, `useUiI18n` | `UiI18n`, `UiMessageKey`, `UiMessages`, `UiMessageValues`, `UiTranslate` |
| [components/ui/list-item-actions.tsx](../../packages/ui/src/components/ui/list-item-actions.tsx) | – | `ListItemActionLabels` |
| [components/ui/marker.tsx](../../packages/ui/src/components/ui/marker.tsx) | – | `MarkerProps` |
| [components/ui/message-scroller.tsx](../../packages/ui/src/components/ui/message-scroller.tsx) | – | `MessageScrollerHandle`, `MessageScrollerProps` |
| [components/ui/message.tsx](../../packages/ui/src/components/ui/message.tsx) | – | `MessageProps` |
| [components/ui/metric-card.tsx](../../packages/ui/src/components/ui/metric-card.tsx) | `metricCardVariants` | `MetricTone` |
| [components/ui/number-field.tsx](../../packages/ui/src/components/ui/number-field.tsx) | – | `NumberFieldProps` |
| [components/ui/ordered-selection.tsx](../../packages/ui/src/components/ui/ordered-selection.tsx) | – | `OrderedSelectionProps` |
| [components/ui/page-header.tsx](../../packages/ui/src/components/ui/page-header.tsx) | – | `PageHeaderProps` |
| [components/ui/page-section.tsx](../../packages/ui/src/components/ui/page-section.tsx) | – | `PageSectionProps` |
| [components/ui/password-field.tsx](../../packages/ui/src/components/ui/password-field.tsx) | – | `PasswordFieldProps` |
| [components/ui/questionnaire.tsx](../../packages/ui/src/components/ui/questionnaire.tsx) | – | `QuestionnaireProps`, `QuestionnaireStep` |
| [components/ui/repeatable-field.tsx](../../packages/ui/src/components/ui/repeatable-field.tsx) | – | `RepeatableFieldProps`, `RepeatableFieldItemProps` |
| [components/ui/save-bar.tsx](../../packages/ui/src/components/ui/save-bar.tsx) | – | `SaveBarProps` |
| [components/ui/search-field.tsx](../../packages/ui/src/components/ui/search-field.tsx) | – | `SearchFieldProps` |
| [components/ui/selection-picker.tsx](../../packages/ui/src/components/ui/selection-picker.tsx) | – | `SelectionPickerProps`, `SelectionPickerLabels`, `SelectionOption` |
| [components/ui/sheet.tsx](../../packages/ui/src/components/ui/sheet.tsx) | – | `SheetPrimitiveProps`, `SheetTriggerPrimitiveProps` |
| [components/ui/sidebar.tsx](../../packages/ui/src/components/ui/sidebar.tsx) | `useSidebar` | – |
| [components/ui/status-badge.tsx](../../packages/ui/src/components/ui/status-badge.tsx) | `statusToneVariants`, `DEFAULT_STATUS_TONES` | `StatusTone → StatusBadgeTone` |
| [components/ui/tabs.tsx](../../packages/ui/src/components/ui/tabs.tsx) | `tabsListVariants` | – |
| [components/ui/tag-input.tsx](../../packages/ui/src/components/ui/tag-input.tsx) | – | `TagInputProps` |
| [components/ui/toggle.tsx](../../packages/ui/src/components/ui/toggle.tsx) | `toggleVariants` | – |
| [components/ui/toolbar.tsx](../../packages/ui/src/components/ui/toolbar.tsx) | – | `ToolbarProps` |
| [components/ui/trace.tsx](../../packages/ui/src/components/ui/trace.tsx) | – | `TraceProps`, `TraceStep` |
| [components/ui/typography.tsx](../../packages/ui/src/components/ui/typography.tsx) | `typographyStyles` | `TypographyProps`, `TypographyTag` |
| [hooks/use-mobile.ts](../../packages/ui/src/hooks/use-mobile.ts) | `useIsMobile` | – |
| [lib/utils.ts](../../packages/ui/src/lib/utils.ts) | `cn` | – |

## Private names

Source exports missing from the public entry and private named render functions stay inside the implementation. Context objects and nested callbacks are excluded. These names are unavailable via the package API.

| Module | Source-only exports | Internal views |
| --- | --- | --- |
| [brand.ts](../../packages/ui/src/brand.ts) | `logoSvgMarkup`, `logoViewBox`, `logoPaths`, `logoBox`, `logoColourFields` | – |
| [components/brand.tsx](../../packages/ui/src/components/brand.tsx) | `LogoVariant` | – |
| [components/dial.tsx](../../packages/ui/src/components/dial.tsx) | – | `Scale` |
| [components/ui/calendar.tsx](../../packages/ui/src/components/ui/calendar.tsx) | – | `CalendarInner`, `MonthDropdown`, `YearDropdown` |
| [components/ui/checklist.tsx](../../packages/ui/src/components/ui/checklist.tsx) | – | `ChecklistStatusIcon` |
| [components/ui/combobox.tsx](../../packages/ui/src/components/ui/combobox.tsx) | – | `ComboboxClear` |
| [components/ui/date-picker.tsx](../../packages/ui/src/components/ui/date-picker.tsx) | – | `SegmentedDateInput`, `DateFieldFeedback` |
| [components/ui/direction.tsx](../../packages/ui/src/components/ui/direction.tsx) | – | `DirectionBoundary` |
| [components/ui/i18n.tsx](../../packages/ui/src/components/ui/i18n.tsx) | – | `LocaleDirection` |
| [components/ui/progress.tsx](../../packages/ui/src/components/ui/progress.tsx) | – | `ProgressContent` |
| [components/ui/sheet.tsx](../../packages/ui/src/components/ui/sheet.tsx) | – | `SheetOverlay` |

## How to read this scan

The TypeScript compiler follows symbol references from the [browser entries](../../scripts/build-ui.ts) and the server-rendered marketing page through functions, variables, JSX props, callbacks and package compositions. Type positions, imports alone, and identically named local functions do not count. Direct test imports are checked separately. Test renders of a product wrapper count under the wrapper’s product code. Build-only assets, server HTML, browser screenshots and string literals are outside the React counts.

This is static reachability. Revisit the roots when adding a surface, dynamic module loader or computed component registry. A gallery reference can be an internal child of a demo. No row certifies rendering, accessibility, bundle size or backend support.
