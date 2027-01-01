import {
  CalendarCheck2Icon,
  ContactIcon,
  ImageIcon,
  LayoutDashboardIcon,
  MessageSquareIcon,
  UsersRoundIcon,
} from "lucide-react";

/** Main menu entries (labels live under `app.sidebar`). Shared by the sidebar and its settings preview. */
export const OWNER_NAV = [
  { href: "/dashboard", labelKey: "dashboard", icon: LayoutDashboardIcon },
  { href: "/inquiries", labelKey: "inquiries", icon: MessageSquareIcon },
  { href: "/bookings", labelKey: "bookings", icon: CalendarCheck2Icon },
  { href: "/clients", labelKey: "clients", icon: ContactIcon },
  { href: "/teams", labelKey: "teams", icon: UsersRoundIcon },
  { href: "/portfolio", labelKey: "portfolio", icon: ImageIcon },
] as const;

export const MEMBER_NAV = [
  { href: "/bookings", labelKey: "bookings", icon: CalendarCheck2Icon },
  { href: "/clients", labelKey: "clients", icon: ContactIcon },
  { href: "/teams", labelKey: "teams", icon: UsersRoundIcon },
] as const;
