"use client";

import React from "react";
import {
  BookOpen,
  Bookmark,
  Brain,
  Briefcase,
  Code2,
  Cpu,
  Folder,
  Globe,
  GraduationCap,
  Headphones,
  Heart,
  Sparkles,
} from "lucide-react";

export const COLLECTION_ICONS = [
  { id: "book", label: "Kitap", Icon: BookOpen },
  { id: "cpu", label: "AI / Teknoloji", Icon: Cpu },
  { id: "code", label: "Yazılım", Icon: Code2 },
  { id: "brain", label: "Öğrenme", Icon: Brain },
  { id: "graduation", label: "Eğitim", Icon: GraduationCap },
  { id: "briefcase", label: "İş", Icon: Briefcase },
  { id: "sparkles", label: "Favori / Özel", Icon: Sparkles },
  { id: "bookmark", label: "Okunacak", Icon: Bookmark },
  { id: "headphones", label: "Sesli", Icon: Headphones },
  { id: "heart", label: "Beğeni", Icon: Heart },
  { id: "globe", label: "Dil / Kültür", Icon: Globe },
  { id: "folder", label: "Klasör", Icon: Folder },
] as const;

export function CollectionIcon({
  icon,
  className = "w-3.5 h-3.5",
  color,
}: {
  icon?: string;
  className?: string;
  color?: string;
}) {
  const found = COLLECTION_ICONS.find((i) => i.id === icon) || COLLECTION_ICONS[0];
  const Icon = found.Icon;
  return <Icon className={className} style={color ? { color } : undefined} />;
}
