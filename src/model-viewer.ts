import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { ThreeMFLoader } from "three/addons/loaders/3MFLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

const cleanups = new WeakMap<HTMLElement, () => void>();

export function clearModelViewer(container: HTMLElement): void {
  cleanups.get(container)?.();
  cleanups.delete(container);
  container.replaceChildren();
}

export async function showModel(container: HTMLElement, url: string, extension: string, title: string, isCurrent: () => boolean = () => true): Promise<void> {
  clearModelViewer(container);
  if (!isCurrent()) return;
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", `3D preview of ${title}`);
  canvas.style.width = "100%"; canvas.style.height = "min(65vh, 640px)"; canvas.style.display = "block";
  container.append(canvas);
  let renderer: THREE.WebGLRenderer;
  try { renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false }); }
  catch { if (isCurrent()) container.textContent = "WebGL is unavailable in this browser. Download the model to open it in another viewer."; return; }

  const scene = new THREE.Scene(); scene.background = new THREE.Color("#f3f5f7");
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100000);
  const controls = new OrbitControls(camera, renderer.domElement); controls.enableDamping = true; controls.dampingFactor = 0.08;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x667080, 2));
  const key = new THREE.DirectionalLight(0xffffff, 2); key.position.set(4, 8, 6); scene.add(key);
  scene.add(new THREE.GridHelper(10, 10, 0x9aa4b2, 0xd2d7de));
  let model: THREE.Object3D | null = null;
  let frame = 0;
  let stopped = false;
  let cleaned = false;
  const resize = (): void => {
    const bounds = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.floor(bounds.width)); const height = Math.max(1, Math.min(Math.floor(bounds.height || 480), 640));
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2)); renderer.setSize(width, height, false);
    camera.aspect = width / height; camera.updateProjectionMatrix();
  };
  const observer = new ResizeObserver(resize); observer.observe(container); resize();
  const animate = (): void => { if (stopped) return; frame = requestAnimationFrame(animate); controls.update(); renderer.render(scene, camera); };
  animate();

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    stopped = true; cancelAnimationFrame(frame); observer.disconnect(); controls.dispose();
    if (model) disposeModel(model);
    renderer.dispose();
  };
  cleanups.set(container, cleanup);

  try {
    let loadedModel: THREE.Object3D | null = null;
    if (extension === ".stl") loadedModel = meshFromGeometry(await new STLLoader().loadAsync(url));
    else if (extension === ".ply") loadedModel = meshFromGeometry(await new PLYLoader().loadAsync(url));
    else if (extension === ".obj") loadedModel = await new OBJLoader().loadAsync(url);
    else if (extension === ".3mf") loadedModel = await new ThreeMFLoader().loadAsync(url);
    else if (extension === ".glb" || extension === ".gltf") loadedModel = (await new GLTFLoader().loadAsync(url)).scene;
    if (!loadedModel) throw new Error(`No viewer is available for ${extension}.`);
    if (stopped || !isCurrent()) {
      disposeModel(loadedModel);
      cleanup();
      if (cleanups.get(container) === cleanup) cleanups.delete(container);
      return;
    }
    model = loadedModel;
    model.traverse(object => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh && !mesh.material) mesh.material = new THREE.MeshStandardMaterial({ color: 0x8aa0b5, metalness: 0.15, roughness: 0.72 });
      if (mesh.geometry && mesh.geometry.getAttribute("position") && !mesh.geometry.getAttribute("normal")) mesh.geometry.computeVertexNormals();
    });
    scene.add(model);
    const bounds = new THREE.Box3().setFromObject(model);
    const center = bounds.getCenter(new THREE.Vector3());
    const dimensions = bounds.getSize(new THREE.Vector3());
    const radius = Math.max(dimensions.length() / 2, 0.1);
    controls.target.copy(center);
    camera.near = Math.max(radius / 1000, 0.001); camera.far = radius * 1000; camera.updateProjectionMatrix();
    camera.position.copy(center).add(new THREE.Vector3(radius * 1.8, radius * 1.25, radius * 2.2));
    camera.lookAt(center); controls.update();
  } catch (error) {
    const showError = !stopped && isCurrent();
    cleanup();
    if (cleanups.get(container) === cleanup) cleanups.delete(container);
    if (showError) container.textContent = `Could not preview this model: ${error instanceof Error ? error.message : "unsupported file data"}. Download the original file instead.`;
  }
}

function disposeModel(model: THREE.Object3D): void {
  model.traverse(object => {
    const mesh = object as THREE.Mesh;
    mesh.geometry?.dispose();
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of materials) {
      for (const value of Object.values(material)) if (value instanceof THREE.Texture) value.dispose();
      material.dispose();
    }
  });
}

function meshFromGeometry(geometry: THREE.BufferGeometry): THREE.Mesh {
  if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: 0x8aa0b5, metalness: 0.15, roughness: 0.72 }));
}
