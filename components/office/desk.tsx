"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useFrame } from "@react-three/fiber";
import { Html } from "@react-three/drei";
import type { ThreeEvent } from "@react-three/fiber";
import { Group, Material, Mesh } from "three";
import { STATUS_COLOR, STATUS_LABEL, type AgentDef, type AgentStatus } from "@/lib/agents";
import { Character } from "@/components/office/character";
import { screenTexture, woodTexture } from "@/lib/office/textures";

interface Props {
  agent: AgentDef;
  status: AgentStatus;
  position: [number, number];
  deskColor: string;
  accent: string;
  selected: boolean;
  seed: number;
  /** El piso está visible: si no, la etiqueta HTML se oculta (drei no la oculta sola). */
  visible: boolean;
  /** "normal" en la vista del piso, "detail" si su sector está en foco, "hidden" si el foco está en otro sector. */
  labelMode: "normal" | "detail" | "hidden";
  /** Hay OTRO agente puntual en foco (no este): el escritorio entero se desvanece. Su cartel (Html
   * de drei) no encoge con la distancia como el resto de la escena, así que con la cámara bien
   * cerca del elegido terminaba tapándolo — se esconde en vez de solo achicarse. */
  dimmed?: boolean;
  accentText?: string;
  /** Reemplaza la etiqueta genérica del estado cuando esta sola no alcanza a explicar la situación
   * (p. ej. "Esperando 3/5 proveedores" en vez de "En espera"). */
  detail?: string;
  onSelect: (id: string) => void;
}

function applyOpacity(list: Material[], value: number) {
  for (const m of list) {
    m.opacity = value;
    m.transparent = value < 1;
  }
}

/** Escritorio + monitor + silla + agente. El muñeco mira a +z (hacia la cámara). */
export function Desk({ agent, status, position, deskColor, accent, selected, seed, visible, labelMode, dimmed, detail, onSelect }: Props) {
  const [hover, setHover] = useState(false);
  const [x, z] = position;
  const screenGlow = status === "working" ? 1.8 : status === "live" ? 1.1 : status === "done" ? 0.6 : 0.08;

  const wood = useMemo(() => woodTexture(deskColor, [1.5, 0.8], 11), [deskColor]);
  const screen = useMemo(() => screenTexture(accent, Math.round(seed * 10)), [accent, seed]);

  const group = useRef<Group>(null);
  const materials = useRef<Material[]>([]);
  const opacity = useRef(dimmed ? 0 : 1);
  const [shown, setShown] = useState(!dimmed);

  // Junta los materiales del escritorio una sola vez, para poder desvanecerlos todos juntos.
  useEffect(() => {
    const list: Material[] = [];
    group.current?.traverse((o) => {
      const m = (o as Mesh).material;
      if (!m) return;
      for (const mat of Array.isArray(m) ? m : [m]) if (!list.includes(mat)) list.push(mat);
    });
    materials.current = list;
  }, []);

  useFrame((_, rawDelta) => {
    const g = group.current;
    if (!g) return;
    const delta = Math.min(rawDelta, 0.1);
    const target = dimmed ? 0 : 1;
    const prev = opacity.current;
    if (Math.abs(prev - target) < 0.002) {
      if (prev !== target) {
        opacity.current = target;
        applyOpacity(materials.current, target);
        g.visible = target > 0;
        if (shown !== !dimmed) setShown(!dimmed);
      }
      return;
    }
    // Entrar es más lento (se nota la transición); salir es más rápido (no estorba al que sí elegiste).
    const next = prev + (target - prev) * (1 - Math.exp(-delta * (dimmed ? 14 : 8)));
    opacity.current = next;
    g.visible = true;
    applyOpacity(materials.current, next);
    const isShown = next > 0.5;
    if (isShown !== shown) setShown(isShown);
  });

  function click(e: ThreeEvent<MouseEvent>) {
    e.stopPropagation();
    onSelect(agent.id);
  }

  return (
    <group
      ref={group}
      position={[x, 0, z]}
      onClick={click}
      onPointerOver={(e) => { e.stopPropagation(); setHover(true); document.body.style.cursor = "pointer"; }}
      onPointerOut={() => { setHover(false); document.body.style.cursor = "auto"; }}
    >
      {/* tapa */}
      <mesh position={[0, 0.74, 0]} castShadow receiveShadow>
        <boxGeometry args={[1.7, 0.06, 0.85]} />
        <meshStandardMaterial map={wood} roughness={0.55} metalness={0.05} />
      </mesh>
      {/* patas */}
      {[[-0.78, -0.35], [0.78, -0.35], [-0.78, 0.35], [0.78, 0.35]].map(([lx, lz], i) => (
        <mesh key={i} position={[lx, 0.36, lz]} castShadow>
          <cylinderGeometry args={[0.025, 0.025, 0.72, 10]} />
          <meshStandardMaterial color="#3a3a3f" roughness={0.4} metalness={0.7} />
        </mesh>
      ))}
      {/* monitor: pantalla mira al agente (-z) */}
      <mesh position={[0, 0.79, 0.2]}>
        <cylinderGeometry args={[0.12, 0.17, 0.03, 16]} />
        <meshStandardMaterial color="#1c1c1f" roughness={0.3} metalness={0.6} />
      </mesh>
      <mesh position={[0, 0.9, 0.2]}>
        <cylinderGeometry args={[0.03, 0.03, 0.2, 10]} />
        <meshStandardMaterial color="#1c1c1f" roughness={0.3} metalness={0.6} />
      </mesh>
      <mesh position={[0, 1.1, 0.2]} castShadow>
        <boxGeometry args={[0.74, 0.46, 0.035]} />
        <meshStandardMaterial color="#1a1a1d" roughness={0.35} metalness={0.5} />
      </mesh>
      <mesh position={[0, 1.1, 0.18]} rotation={[0, Math.PI, 0]}>
        <planeGeometry args={[0.68, 0.4]} />
        <meshStandardMaterial map={screen} emissiveMap={screen} emissive="#ffffff" emissiveIntensity={screenGlow} toneMapped={false} roughness={0.2} />
      </mesh>
      {/* teclado y mouse */}
      <mesh position={[0, 0.78, -0.15]}>
        <boxGeometry args={[0.46, 0.02, 0.15]} />
        <meshStandardMaterial color="#2b2b30" roughness={0.6} />
      </mesh>
      <mesh position={[0.4, 0.78, -0.12]}>
        <capsuleGeometry args={[0.03, 0.04, 4, 8]} />
        <meshStandardMaterial color="#2b2b30" roughness={0.6} />
      </mesh>
      {/* taza */}
      <mesh position={[-0.6, 0.81, 0.05]}>
        <cylinderGeometry args={[0.045, 0.04, 0.09, 12]} />
        <meshStandardMaterial color="#f4f1ea" roughness={0.5} />
      </mesh>
      {/* silla */}
      <group position={[0, 0, -0.95]}>
        <mesh position={[0, 0.44, 0]} castShadow>
          <boxGeometry args={[0.52, 0.07, 0.5]} />
          <meshStandardMaterial color="#232327" roughness={0.8} />
        </mesh>
        <mesh position={[0, 0.8, -0.22]} rotation={[-0.1, 0, 0]} castShadow>
          <boxGeometry args={[0.5, 0.66, 0.07]} />
          <meshStandardMaterial color="#232327" roughness={0.8} />
        </mesh>
        <mesh position={[0, 0.22, 0]}>
          <cylinderGeometry args={[0.03, 0.03, 0.4, 10]} />
          <meshStandardMaterial color="#3a3a3f" roughness={0.4} metalness={0.7} />
        </mesh>
        {[0, 1.26, 2.51, 3.77, 5.03].map((r) => (
          <mesh key={r} position={[Math.cos(r) * 0.16, 0.03, Math.sin(r) * 0.16]} rotation={[0, -r, 0]}>
            <boxGeometry args={[0.3, 0.03, 0.04]} />
            <meshStandardMaterial color="#3a3a3f" roughness={0.4} metalness={0.7} />
          </mesh>
        ))}
      </group>
      {/* agente */}
      <group position={[0, 0, -0.8]}>
        <Character tier={agent.tier} status={status} seed={seed} visible={visible} />
      </group>
      {/* halo de selección */}
      {(selected || hover) && (
        <mesh position={[0, 0.02, -0.3]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[1.25, 1.4, 48]} />
          <meshBasicMaterial color={selected ? accent : "#ffffff"} transparent opacity={selected ? 0.9 : 0.4} />
        </mesh>
      )}
      {/* etiqueta flotante */}
      <Html position={[0, 1.95, -0.8]} center distanceFactor={14} zIndexRange={[50, 0]} style={{ pointerEvents: "none" }}>
        {/* La etiqueta también abre el panel: es lo más fácil de tocar, sobre todo en el celular. */}
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onSelect(agent.id); }}
          style={{ visibility: visible && shown && labelMode !== "hidden" ? "visible" : "hidden", pointerEvents: visible && shown && labelMode !== "hidden" ? "auto" : "none" }}
          className={`flex cursor-pointer flex-col items-center whitespace-nowrap rounded-lg border bg-black/85 text-white shadow-lg backdrop-blur transition hover:bg-black ${labelMode === "detail" ? "px-3 py-2" : "px-2.5 py-1.5"} ${selected ? "border-amber-400" : "border-white/15"}`}
        >
          <div className="flex items-center gap-1.5">
            <span className={`font-bold leading-none ${labelMode === "detail" ? "text-[13px]" : "text-[12px]"}`}>{agent.persona}</span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[8px] font-extrabold uppercase tracking-wider leading-none ${status === "working" ? "animate-pulse" : ""}`}
              style={{ background: STATUS_COLOR[status], color: status === "done" ? "#1a1200" : "#fff", boxShadow: `0 0 8px ${STATUS_COLOR[status]}` }}
            >
              {status === "idle" ? "zZz" : detail ?? STATUS_LABEL[status]}
            </span>
          </div>
          <div className="mt-0.5 text-[9px] font-medium uppercase tracking-[0.18em] text-white/55 leading-none">{agent.name}</div>
          {/* tarea: chiquita siempre; con el sector en foco, más detalle */}
          {/* Nombre + tarea corta siempre: la explicación larga vive en el panel, al tocar el agente. */}
          <div className={`mt-1 leading-none ${labelMode === "detail" ? "text-[10px] text-white/85" : "text-[8px] text-white/50"}`}>
            {agent.task}
          </div>
        </button>
      </Html>
    </group>
  );
}
