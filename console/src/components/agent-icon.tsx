// Curated minimal Lucide icon map for AgentIdentity (`kind === 'icon'`).
import {
  BookOpen,
  Bot,
  Briefcase,
  Calendar,
  Code2,
  Compass,
  Cpu,
  Database,
  FileText,
  FlaskConical,
  Globe,
  Heart,
  Home,
  Layers,
  Rocket,
  Server,
  Shield,
  Sparkles,
  Terminal,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { AgentIconId } from '@shared/agent-identity.ts';

export const AGENT_ICONS: Record<AgentIconId, LucideIcon> = {
  terminal: Terminal,
  cpu: Cpu,
  layers: Layers,
  server: Server,
  rocket: Rocket,
  globe: Globe,
  home: Home,
  heart: Heart,
  book: BookOpen,
  flask: FlaskConical,
  shield: Shield,
  calendar: Calendar,
  'file-text': FileText,
  zap: Zap,
  code: Code2,
  database: Database,
  compass: Compass,
  briefcase: Briefcase,
  sparkles: Sparkles,
  bot: Bot,
};

export function AgentIdentityGlyph({ icon, className }: { icon: AgentIconId; className?: string }) {
  const Icon = AGENT_ICONS[icon] ?? Bot;
  return <Icon className={className} strokeWidth={2} aria-hidden="true" />;
}
