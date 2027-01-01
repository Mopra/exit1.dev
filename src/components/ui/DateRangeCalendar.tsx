"use client"

import React from "react"
import { type DateRange } from "react-day-picker"
import { CalendarIcon, X } from "lucide-react"

import { Calendar } from "@/components/ui/calendar"
import { Button } from "@/components/ui/Button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer"
import { cn } from "@/lib/utils"
import { daysInRange, endDayLimits, pickDay } from "@/lib/date-range-pick"
import { useMobile } from "@/hooks/useMobile"

interface DateRangePreset {
  label: string
  getValue: () => DateRange
}

const getDateRangePresets = (maxRangeDays?: number): DateRangePreset[] => {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  
  const presets: DateRangePreset[] = [
    {
      label: "Last 7 days",
      getValue: () => {
        const from = new Date(today)
        from.setDate(from.getDate() - 6)
        return { from, to: today }
      }
    },
    {
      label: "Last 14 days",
      getValue: () => {
        const from = new Date(today)
        from.setDate(from.getDate() - 13)
        return { from, to: today }
      }
    },
    {
      label: "Last 30 days",
      getValue: () => {
        const from = new Date(today)
        from.setDate(from.getDate() - 29)
        return { from, to: today }
      }
    },
    {
      label: "This month",
      getValue: () => {
        const from = new Date(today.getFullYear(), today.getMonth(), 1)
        return { from, to: today }
      }
    },
    {
      label: "Last month",
      getValue: () => {
        const from = new Date(today.getFullYear(), today.getMonth() - 1, 1)
        const to = new Date(today.getFullYear(), today.getMonth(), 0)
        return { from, to }
      }
    }
  ]
  
  // Filter presets that exceed maxRangeDays
  if (maxRangeDays) {
    return presets.filter(preset => {
      const range = preset.getValue()
      if (!range.from || !range.to) return true
      return daysInRange(range.from, range.to) <= maxRangeDays
    })
  }
  
  return presets
}

interface DateRangeCalendarProps {
  dateRange?: DateRange
  onDateRangeChange: (range: DateRange | undefined) => void
  className?: string
  placeholder?: string
  maxRangeDays?: number
}

export function DateRangeCalendar({
  dateRange,
  onDateRangeChange,
  className,
  placeholder = "Pick a date range",
  maxRangeDays
}: DateRangeCalendarProps) {
  const isMobile = useMobile(768)
  const [open, setOpen] = React.useState(false)
  const presets = React.useMemo(() => getDateRangePresets(maxRangeDays), [maxRangeDays])
  
  const formatDateRange = (range: DateRange | undefined) => {
    if (!range?.from) return placeholder
    
    if (!range.to || range.to.getTime() === range.from.getTime()) {
      return range.from.toLocaleDateString()
    }
    
    return `${range.from.toLocaleDateString()} to ${range.to.toLocaleDateString()}`
  }

  // The range being picked. The parent only hears about a finished range, so
  // the page does not reload after the first click.
  const [draft, setDraft] = React.useState<DateRange | undefined>(undefined)
  const pickingEnd = Boolean(draft?.from && !draft.to)
  const limits = endDayLimits(draft, maxRangeDays)
  const disabledDays = limits ? [{ before: limits.first }, { after: limits.last }] : undefined

  const handleOpenChange = (next: boolean) => {
    if (next) setDraft(dateRange)
    setOpen(next)
  }

  const commit = (range: DateRange | undefined) => {
    onDateRangeChange(range)
    setOpen(false)
  }

  const handleDayClick = (_range: DateRange | undefined, day: Date) => {
    const next = pickDay(draft, day)
    setDraft(next)
    // On mobile the Apply button commits.
    if (!isMobile && next.to) commit(next)
  }

  const handlePresetClick = (preset: DateRangePreset) => {
    const range = preset.getValue()
    if (isMobile) {
      setDraft(range)
    } else {
      commit(range)
    }
  }

  const handleApply = () => {
    if (!draft?.from) return
    commit({ from: draft.from, to: draft.to ?? draft.from })
  }

  const presetsUI = (
    <div className="flex flex-wrap gap-2">
      {presets.map((preset) => (
        <Button
          key={preset.label}
          variant="outline"
          size="sm"
          onClick={() => handlePresetClick(preset)}
          className="text-xs"
        >
          {preset.label}
        </Button>
      ))}
      {dateRange && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => commit(undefined)}
          className="text-xs cursor-pointer"
        >
          <X className="size-3.5" />
          Clear dates
        </Button>
      )}
    </div>
  )

  const hintUI = (
    <p className="text-xs text-muted-foreground" aria-live="polite">
      {pickingEnd
        ? "Now pick the end day. Pick the same day again for a single day."
        : "Pick the start day."}
    </p>
  )

  const triggerButton = (
    <Button
      id="date"
      variant="outline"
      size="sm"
      className={cn(
        "w-full justify-start text-left font-normal cursor-pointer",
        !dateRange && "text-muted-foreground"
      )}
    >
      <CalendarIcon className="mr-2 h-4 w-4" />
      {formatDateRange(dateRange)}
    </Button>
  )

  // Use Drawer on mobile for better UX
  if (isMobile) {
    return (
      <div className={cn("grid gap-2", className)}>
        <Drawer open={open} onOpenChange={handleOpenChange}>
          <DrawerTrigger asChild>
            {triggerButton}
          </DrawerTrigger>
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle>Select date range</DrawerTitle>
            </DrawerHeader>
            <div className="p-4 pb-8 flex flex-col items-center gap-4">
              {presetsUI}
              {hintUI}
              <Calendar
                mode="range"
                defaultMonth={dateRange?.from}
                selected={draft}
                onSelect={handleDayClick}
                disabled={disabledDays}
                numberOfMonths={1}
                className="rounded-lg border"
              />
              <Button
                onClick={handleApply}
                disabled={!draft?.from}
                className="w-full"
              >
                Apply
              </Button>
            </div>
          </DrawerContent>
        </Drawer>
      </div>
    )
  }

  // Use Popover on desktop
  return (
    <div className={cn("grid gap-2", className)}>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          {triggerButton}
        </PopoverTrigger>
        <PopoverContent
          className="w-auto p-0 overflow-hidden"
          align="start"
        >
          <div className="flex flex-col gap-3 p-3">
            {presetsUI}
            {hintUI}
            <Calendar
              mode="range"
              defaultMonth={dateRange?.from}
              selected={draft}
              onSelect={handleDayClick}
              disabled={disabledDays}
              numberOfMonths={2}
              className="rounded-lg border shadow-sm"
            />
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
