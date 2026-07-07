import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  CONFERENCE_ROOM_SLASH_COMMANDS,
  conferenceRoomSlashCommandDescription,
  conferenceRoomSlashCommandLabel,
  expandComposerSkillSlashPrefix,
  parseConferenceRoomSubmitInput,
  type ConversationMode,
  type V1ConversationMode,
} from "@paperclipai/shared";
import { companySkillsApi } from "../api/companySkills";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { ChatComposer, type ChatComposerHandle, type ChatComposerProps } from "./ChatComposer";

type SlashOption = {
  id: string;
  group: "room" | "skill";
  label: string;
  description: string | null;
  insertText: string;
  searchTerms: string[];
};

function detectSlashState(value: string, cursor: number): { query: string; start: number } | null {
  const before = value.slice(0, cursor);
  const slashIndex = before.lastIndexOf("/");
  if (slashIndex < 0) return null;
  if (slashIndex > 0 && !/\s/.test(before[slashIndex - 1]!)) return null;
  const query = before.slice(slashIndex + 1);
  if (/\s/.test(query)) return null;
  return { query, start: slashIndex };
}

export function ConferenceRoomComposer({
  companyId,
  conversationMode,
  onUpdateRoomMode,
  onEndBrainstorm,
  value,
  onChange,
  onSubmit,
  ...composerProps
}: {
  companyId: string | null;
  conversationMode: ConversationMode | string;
  onUpdateRoomMode: (input: { conversationMode?: V1ConversationMode; modeObjective?: string | null }) => void;
  onEndBrainstorm: () => void;
  value: string;
  onChange: (value: string) => void;
  onSubmit: (body: string) => void;
} & Omit<ChatComposerProps, "value" | "onChange" | "onSubmit">) {
  const composerRef = useRef<ChatComposerHandle>(null);
  const [slashState, setSlashState] = useState<{ query: string; start: number } | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);

  const { data: companySkills = [] } = useQuery({
    queryKey: companyId ? queryKeys.companySkills.list(companyId) : ["company-skills", "__none__"],
    queryFn: () => companySkillsApi.list(companyId!),
    enabled: Boolean(companyId),
  });

  const slashOptions = useMemo<SlashOption[]>(() => {
    const roomOptions = CONFERENCE_ROOM_SLASH_COMMANDS.flatMap((command) => {
      if (command === "end" && conversationMode !== "brainstorm") return [];
      return [{
        id: `room:${command}`,
        group: "room" as const,
        label: `/${command}`,
        description: conferenceRoomSlashCommandDescription(command),
        insertText: command === "end" ? "" : `/${command}${command === "objective" || command === "brainstorm" ? " " : ""}`,
        searchTerms: [command, conferenceRoomSlashCommandLabel(command)],
      }];
    });

    const skillOptions = companySkills.map((skill) => ({
      id: `skill:${skill.id}`,
      group: "skill" as const,
      label: `/${skill.slug}`,
      description: skill.description ?? skill.name,
      insertText: `/${skill.slug} `,
      searchTerms: [skill.slug, skill.name, skill.key],
    }));

    return [...roomOptions, ...skillOptions];
  }, [companySkills, conversationMode]);

  const filteredSlashOptions = useMemo(() => {
    if (!slashState) return [];
    const q = slashState.query.trim().toLowerCase();
    return slashOptions
      .filter((option) => {
        if (!q) return true;
        return option.searchTerms.some((term) => term.toLowerCase().includes(q))
          || option.label.toLowerCase().includes(q);
      })
      .slice(0, 12);
  }, [slashOptions, slashState]);

  useEffect(() => {
    setSlashIndex(0);
  }, [slashState?.query, slashState?.start]);

  const syncSlashState = useCallback((nextValue: string) => {
    const textarea = composerRef.current?.getTextarea();
    const cursor = textarea?.selectionStart ?? nextValue.length;
    setSlashState(detectSlashState(nextValue, cursor));
  }, []);

  const applySlashSelection = useCallback((option: SlashOption) => {
    const textarea = composerRef.current?.getTextarea();
    const cursor = textarea?.selectionStart ?? value.length;
    const activeSlash = detectSlashState(value, cursor) ?? slashState;
    if (!activeSlash) return;

    if (option.group === "room" && option.id === "room:end") {
      setSlashState(null);
      onChange("");
      onEndBrainstorm();
      return;
    }

    const before = value.slice(0, activeSlash.start);
    const after = value.slice(cursor);
    const next = `${before}${option.insertText}${after}`;
    onChange(next);
    setSlashState(null);
    requestAnimationFrame(() => {
      const el = composerRef.current?.getTextarea();
      if (!el) return;
      el.focus();
      const pos = before.length + option.insertText.length;
      el.setSelectionRange(pos, pos);
    });
  }, [onChange, onEndBrainstorm, slashState, value]);

  const handleSubmit = useCallback(() => {
    const parsed = parseConferenceRoomSubmitInput(value);
    if (parsed.kind === "room_command") {
      onChange("");
      setSlashState(null);
      if (parsed.command === "brainstorm") {
        onUpdateRoomMode({
          conversationMode: "brainstorm",
          ...(parsed.args.trim() ? { modeObjective: parsed.args.trim() } : {}),
        });
        return;
      }
      if (parsed.command === "discussion") {
        onUpdateRoomMode({ conversationMode: "discussion" });
        return;
      }
      if (parsed.command === "end") {
        onEndBrainstorm();
        return;
      }
      if (parsed.command === "objective") {
        onUpdateRoomMode({
          ...(conversationMode !== "brainstorm" ? { conversationMode: "brainstorm" } : {}),
          modeObjective: parsed.args.trim() || null,
        });
        return;
      }
      return;
    }

    const expanded = expandComposerSkillSlashPrefix(parsed.body, companySkills);
    onSubmit(expanded);
  }, [
    companySkills,
    conversationMode,
    onChange,
    onUpdateRoomMode,
    onEndBrainstorm,
    onSubmit,
    value,
  ]);

  const handleChange = useCallback((nextValue: string) => {
    onChange(nextValue);
    requestAnimationFrame(() => syncSlashState(nextValue));
  }, [onChange, syncSlashState]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!slashState || filteredSlashOptions.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSlashIndex((current) => (current + 1) % filteredSlashOptions.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setSlashIndex((current) => (current - 1 + filteredSlashOptions.length) % filteredSlashOptions.length);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setSlashState(null);
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      const option = filteredSlashOptions[slashIndex];
      if (option) applySlashSelection(option);
    }
  }, [applySlashSelection, filteredSlashOptions, slashIndex, slashState]);

  return (
    <div className="relative">
      {slashState && filteredSlashOptions.length > 0 ? (
        <div className="absolute bottom-full left-0 right-0 z-20 mb-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-md">
          {filteredSlashOptions.map((option, index) => (
            <button
              key={option.id}
              type="button"
              className={cn(
                "flex w-full flex-col rounded-md px-2.5 py-2 text-left text-sm",
                index === slashIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
              )}
              onMouseDown={(event) => {
                event.preventDefault();
                applySlashSelection(option);
              }}
            >
              <span className="font-medium">{option.label}</span>
              {option.description ? (
                <span className="line-clamp-2 text-xs text-muted-foreground">{option.description}</span>
              ) : null}
              <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
                {option.group === "room" ? "Room" : "Skill"}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      <ChatComposer
        ref={composerRef}
        {...composerProps}
        value={value}
        onChange={handleChange}
        onSubmit={handleSubmit}
        onTextareaKeyDown={handleKeyDown}
      />
    </div>
  );
}
