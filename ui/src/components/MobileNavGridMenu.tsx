import { useMemo } from "react";
import { useNavigate } from "@/lib/router";
import {
  CircleDot,
  FolderOpen,
  History,
  Inbox,
  LayoutDashboard,
  MessagesSquare,
  Network,
  Search,
  Settings,
  SquarePen,
  Target,
  Users,
  X,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { instanceSettingsApi } from "../api/instanceSettings";
import { queryKeys } from "../lib/queryKeys";
import { useInboxBadge } from "../hooks/useInboxBadge";
import { useCurrentCompanyMembershipRole } from "../hooks/useCurrentCompanyMembershipRole";
import { SIDEBAR_SCROLL_RESET_STATE } from "../lib/navigation-scroll";

type GridItem = {
  id: string;
  label: string;
  icon: typeof LayoutDashboard;
  onClick: () => void;
  badge?: number;
};

interface MobileNavGridMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function MobileNavGridMenu({ open, onOpenChange }: MobileNavGridMenuProps) {
  const navigate = useNavigate();
  const { selectedCompanyId } = useCompany();
  const { openNewIssue } = useDialogActions();
  const inboxBadge = useInboxBadge(selectedCompanyId);
  const { isConsultant } = useCurrentCompanyMembershipRole(selectedCompanyId);
  const { data: experimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });

  const conferenceRoomChatEnabled =
    isConsultant ||
    experimentalSettings?.enableConferenceRoomChat === true ||
    experimentalSettings?.enableConferenceRoomMultiplayer === true;
  const streamlined = experimentalSettings?.enableStreamlinedLeftNavigation !== false;

  const items = useMemo<GridItem[]>(() => {
    const go = (to: string) => {
      navigate(to, { state: SIDEBAR_SCROLL_RESET_STATE });
      onOpenChange(false);
    };
    const act = (handler: () => void) => {
      handler();
      onOpenChange(false);
    };

    if (isConsultant) {
      const consultantItems: GridItem[] = [];
      if (conferenceRoomChatEnabled) {
        consultantItems.push({
          id: "room",
          label: "Room",
          icon: MessagesSquare,
          onClick: () => go("/board-chat"),
        });
      }
      consultantItems.push(
        { id: "inbox", label: "Inbox", icon: Inbox, badge: inboxBadge.inbox, onClick: () => go("/inbox") },
        { id: "tasks", label: "Tasks", icon: CircleDot, onClick: () => go("/issues") },
        { id: "search", label: "Search", icon: Search, onClick: () => go("/search") },
      );
      return consultantItems;
    }

    const grid: GridItem[] = [
      { id: "new-task", label: "New Task", icon: SquarePen, onClick: () => act(() => openNewIssue()) },
      { id: "dashboard", label: "Dashboard", icon: LayoutDashboard, onClick: () => go("/dashboard") },
      { id: "inbox", label: "Inbox", icon: Inbox, badge: inboxBadge.inbox, onClick: () => go("/inbox") },
    ];

    if (conferenceRoomChatEnabled) {
      grid.push({
        id: "room",
        label: "Room",
        icon: MessagesSquare,
        onClick: () => go("/board-chat"),
      });
    }

    grid.push(
      { id: "tasks", label: "Tasks", icon: CircleDot, onClick: () => go("/issues") },
      { id: "goals", label: "Goals", icon: Target, onClick: () => go("/goals") },
    );

    if (streamlined) {
      grid.push({
        id: "projects",
        label: "Projects",
        icon: FolderOpen,
        onClick: () => go("/projects"),
      });
    }

    grid.push(
      { id: "agents", label: "Agents", icon: Users, onClick: () => go("/agents/all") },
      { id: "search", label: "Search", icon: Search, onClick: () => go("/search") },
      { id: "activity", label: "Activity", icon: History, onClick: () => go("/activity") },
      { id: "org", label: "Org", icon: Network, onClick: () => go("/org") },
      { id: "settings", label: "Settings", icon: Settings, onClick: () => go("/company/settings") },
    );

    return grid;
  }, [
    conferenceRoomChatEnabled,
    inboxBadge.inbox,
    isConsultant,
    navigate,
    onOpenChange,
    openNewIssue,
    streamlined,
  ]);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        className="rounded-t-[28px] border-0 bg-background/95 px-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pt-5 backdrop-blur supports-[backdrop-filter]:bg-background/90"
      >
        <SheetTitle className="sr-only">Navigation menu</SheetTitle>
        <div className="grid grid-cols-4 gap-x-1 gap-y-5">
          {items.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className="flex min-w-0 flex-col items-center gap-2 rounded-lg px-1 py-1 transition-colors hover:bg-accent/40"
                onClick={item.onClick}
              >
                <span className="relative grid h-[52px] w-full max-w-[72px] place-items-center rounded-2xl bg-muted/70">
                  <Icon className="h-5 w-5 text-foreground" />
                  {item.badge != null && item.badge > 0 ? (
                    <span className="absolute -right-1 -top-1 rounded-full bg-primary px-1.5 py-0.5 text-[9px] leading-none text-primary-foreground">
                      {item.badge > 99 ? "99+" : item.badge}
                    </span>
                  ) : null}
                </span>
                <span className="w-full truncate text-center text-[11px] font-medium text-muted-foreground">
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
        <div className="mt-5 flex justify-end">
          <Button
            type="button"
            variant="secondary"
            size="icon"
            className="h-12 w-12 rounded-full"
            aria-label="Close menu"
            onClick={() => onOpenChange(false)}
          >
            <X className="h-5 w-5" />
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
