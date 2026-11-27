import "react-native-url-polyfill/auto";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator, FlatList, Image, Linking, Modal, Pressable,
  ScrollView, StyleSheet, Text, TextInput, View,
} from "react-native";
import { initialWindowMetrics, SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import {
  Client, InterruptedUpload, connectManually, forgetSession, loadSession, pairDevice, previewOfflinePdf,
  type DocumentItem, type Folder, type LocalFile, type Session,
} from "./src/lib/client";

const DEMO_FOLDERS: Folder[] = [{ id: "financeiro", name: "Financeiro", path: "/Financeiro" }];
const DEMO_DOCUMENTS: DocumentItem[] = [
  demoDocument("recibo", "Comprovante de pagamento.md", "# Comprovante\nPagamento de manutenção do jardim.\nData: 12/08/2026", "financeiro"),
  demoDocument("contrato", "Contrato de locação.md", "# Contrato de locação\nPrazo de 12 meses.\nVistoria agendada para setembro.", null),
];

function demoDocument(id: string, name: string, text: string, folderId: string | null): DocumentItem {
  return { id, name, folderId, ocrText: text, summary: text, ocrStatus: "done",
    mimeType: "text/markdown", currentVersion: 1, sizeBytes: text.length };
}

function Action({ title, onPress, disabled, primary }: {
  title: string; onPress: () => void; disabled?: boolean; primary?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
    onPress={onPress} style={[styles.action, primary && styles.primary, disabled && styles.disabled]}>
    <Text style={primary ? styles.primaryLabel : styles.label}>{title}</Text>
  </Pressable>;
}

function CameraDialog({ mode, onCancel, onQr, onCapture }: {
  mode: "qr" | "document"; onCancel: () => void; onQr: (uri: string) => void; onCapture: (file: LocalFile) => void;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const accepted = useRef(false);
  const camera = useRef<CameraView>(null);
  async function takePhoto() {
    if (accepted.current) return;
    accepted.current = true;
    try {
      const picture = await camera.current?.takePictureAsync({ quality: 0.85 });
      if (!picture) throw new Error("A câmera não retornou uma imagem.");
      const info = await FileSystem.getInfoAsync(picture.uri);
      if (!info.exists) throw new Error("Imagem indisponível.");
      onCapture({ uri: picture.uri, size: info.size, mimeType: "image/jpeg",
        name: `Digitalização ${new Date().toISOString().replace(/[:.]/g, "-")}.jpg` });
    } catch (err) {
      setError(message(err));
      accepted.current = false;
    }
  }
  return <ScreenModal onClose={onCancel}>
      <View style={styles.body}>
        <Text style={styles.heading}>{mode === "qr" ? "Ler convite" : "Digitalizar documento"}</Text>
        <Text style={styles.muted}>{mode === "qr" ? "Enquadre o QR Code do Homelab." : "Enquadre a página com luz uniforme."}</Text>
        {permission?.granted ? <>
          <CameraView ref={camera} style={styles.camera} facing="back" onCameraReady={() => setReady(true)}
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={mode === "qr" ? ({ data }) => {
              if (accepted.current || !data.startsWith("arquivoteca://pair?")) return;
              accepted.current = true;
              onQr(data);
            } : undefined} />
          {mode === "document" && <Action title="Capturar e enviar" primary disabled={!ready} onPress={() => void takePhoto()} />}
        </> : <Action title="Permitir acesso à câmera" onPress={() => void (permission?.canAskAgain === false ? Linking.openSettings() : requestPermission())} />}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        <Action title="Voltar" onPress={onCancel} />
      </View>
  </ScreenModal>;
}

function ScreenModal({ children, onClose, visible = true }: {
  children: ReactNode;
  onClose: () => void;
  visible?: boolean;
}) {
  return (
    <Modal animationType="slide" visible={visible} onRequestClose={onClose} statusBarTranslucent>
      <SafeAreaProvider>
        <SafeAreaView style={styles.screen}>
          <StatusBar style="light" translucent backgroundColor="transparent" />
          {children}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

interface OfflineEntry { document: DocumentItem; uri: string }

function offlineRoot(scope: string) {
  if (!FileSystem.documentDirectory) throw new Error("Armazenamento local indisponível.");
  return `${FileSystem.documentDirectory}arquivoteca/${encodeURIComponent(scope)}/`;
}

async function listOffline(root: string): Promise<OfflineEntry[]> {
  const rootInfo = await FileSystem.getInfoAsync(root);
  if (!rootInfo.exists) return [];
  const names = await FileSystem.readDirectoryAsync(root);
  return (await Promise.all(names.filter((name) => name.endsWith(".json")).map(async (name) => {
    try {
      const entry = JSON.parse(await FileSystem.readAsStringAsync(root + name)) as OfflineEntry;
      return (await FileSystem.getInfoAsync(entry.uri)).exists ? entry : null;
    } catch {
      return null;
    }
  }))).filter((entry): entry is OfflineEntry => entry !== null);
}

function Markdown({ text }: { text: string }) {
  return <View>{text.split("\n").map((line, index) =>
    <Text key={index} style={line.startsWith("#") ? styles.subheading : styles.label}>
      {line.replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "• ")}
    </Text>,
  )}</View>;
}

function DocumentView({ doc, client, cached, onClose, onOffline }: {
  doc: DocumentItem; client: Client | null; cached?: OfflineEntry; onClose: () => void; onOffline: () => Promise<void>;
}) {
  const [page, setPage] = useState(1);
  const [preview, setPreview] = useState<{ text?: string; image?: string }>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const pdf = doc.mimeType === "application/pdf";
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setPreview({});
    async function load() {
      if (cached && pdf) return previewOfflinePdf(cached.uri, page);
      if (cached && doc.mimeType.startsWith("image/")) return { image: cached.uri };
      if (cached && (doc.mimeType.startsWith("text/") || /\.(md|txt|json)$/i.test(doc.name))) {
        return { text: await FileSystem.readAsStringAsync(cached.uri) };
      }
      if (!client) return { text: doc.ocrText || doc.summary };
      return client.preview(doc, page);
    }
    void load().then((value) => { if (active) setPreview(value); })
      .catch((err) => { if (active) setError(message(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [cached, client, doc, page, pdf]);
  return <ScreenModal onClose={onClose}>
      <ScrollView contentContainerStyle={styles.body}>
        <Action title="Voltar aos arquivos" onPress={onClose} />
        <Text style={styles.heading}>{doc.name}</Text>
        <Text style={styles.muted}>Versão {doc.currentVersion} · OCR {doc.ocrStatus}</Text>
        <Action title={cached ? "Liberar espaço local" : "Manter offline"} disabled={saving} onPress={() => {
          setSaving(true);
          void onOffline().catch((err) => setError(message(err))).finally(() => setSaving(false));
        }} />
        {pdf && (client || cached) && <View style={styles.row}>
          <Action title="Página anterior" disabled={page <= 1 || loading} onPress={() => setPage(page - 1)} />
          <Text style={styles.muted}>{page}</Text>
          <Action title="Próxima página" disabled={loading || Boolean(error)} onPress={() => setPage(page + 1)} />
        </View>}
        {loading && <ActivityIndicator />}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {error && pdf && cached ? <Text style={styles.label}>{doc.ocrText}</Text> : null}
        {preview.image && <Image accessible accessibilityLabel={doc.name} source={{ uri: preview.image }}
          resizeMode="contain" style={styles.previewImage} />}
        {preview.text !== undefined && (/\.md$/i.test(doc.name) || doc.mimeType === "text/markdown"
          ? <Markdown text={preview.text} /> : <Text selectable style={styles.label}>{preview.text}</Text>)}
      </ScrollView>
  </ScreenModal>;
}

function Arquivoteca() {
  const [session, setSession] = useState<Session | null>(null);
  const [demo, setDemo] = useState(process.env.EXPO_PUBLIC_DEMO_MODE === "1");
  const client = useMemo(() => session ? new Client(session) : null, [session]);
  const [loadingSession, setLoadingSession] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [code, setCode] = useState("");
  const [camera, setCamera] = useState<"qr" | "document" | null>(null);
  const [link, setLink] = useState("");
  const [deviceName, setDeviceName] = useState("Arquivoteca Mobile");
  const [advanced, setAdvanced] = useState(false);
  const [address, setAddress] = useState("");
  const [token, setToken] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [about, setAbout] = useState(false);
  const [query, setQuery] = useState("");
  const [folderId, setFolderId] = useState<string | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [docs, setDocs] = useState<DocumentItem[]>([]);
  const [demoDocs, setDemoDocs] = useState(DEMO_DOCUMENTS);
  const [offline, setOffline] = useState<OfflineEntry[]>([]);
  const [onlyOffline, setOnlyOffline] = useState(false);
  const [selected, setSelected] = useState<DocumentItem | null>(null);
  const [revision, setRevision] = useState(0);
  const [uploadRetry, setUploadRetry] = useState<{ file: LocalFile; folderId: string | null; id: string } | null>(null);
  const root = session || demo ? offlineRoot(session?.deviceId ?? "demo") : null;

  useEffect(() => {
    void loadSession().then((saved) => {
      if (saved) { setSession(saved); setDemo(false); }
    }).catch((err) => setError(message(err))).finally(() => setLoadingSession(false));
    const acceptLink = (url: string | null) => {
      if (url?.startsWith("arquivoteca://pair?")) { setDemo(false); setLink(url); }
    };
    void Linking.getInitialURL().then(acceptLink);
    const subscription = Linking.addEventListener("url", ({ url }) => acceptLink(url));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    let active = true;
    if (root) void listOffline(root).then((entries) => { if (active) setOffline(entries); })
      .catch((err) => { if (active) setError(message(err)); });
    else setOffline([]);
    return () => { active = false; };
  }, [root]);

  useEffect(() => {
    let active = true;
    if (client) void client.folders().then((list) => { if (active) setFolders(list); })
      .catch((err) => { if (active) setError(message(err)); });
    else setFolders(demo ? DEMO_FOLDERS : []);
    return () => { active = false; };
  }, [client, demo, revision]);

  useEffect(() => {
    let active = true;
    if (onlyOffline) return;
    const value = query.trim();
    if (demo) {
      setDocs(demoDocs.filter((doc) => (!folderId || doc.folderId === folderId) &&
        `${doc.name} ${doc.ocrText}`.toLocaleLowerCase().includes(value.toLocaleLowerCase())));
    }
    const timer = setTimeout(() => {
      if (client) void client.documents(folderId, value).then((list) => { if (active) setDocs(list); })
        .catch((err) => { if (active) setError(message(err)); });
    }, value ? 180 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [client, demo, demoDocs, folderId, onlyOffline, query, revision]);

  async function perform(action: () => Promise<void>) {
    setError("");
    setBusy(true);
    try { await action(); } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }

  function pair(uri: string) {
    setCode("");
    void perform(async () => {
      try {
        const connected = await pairDevice(uri, deviceName.trim() || "Arquivoteca Mobile", setCode);
        setSession(connected);
        setLink("");
      } finally {
        setCode("");
      }
    });
  }

  async function upload(file: LocalFile, targetFolder: string | null, resumeId?: string) {
    const isDemoText = file.mimeType.startsWith("text/") || /\.(md|txt)$/i.test(file.name);
    try {
      const doc = client
        ? await client.upload(file, targetFolder, (progress) => setNotice(`Enviando ${progress}%`), resumeId)
        : demoDocument(`demo-${Date.now()}`, file.name,
          isDemoText ? await FileSystem.readAsStringAsync(file.uri) : "Digitalização de demonstração.", targetFolder);
      if (!client) setDemoDocs((items) => [doc, ...items]);
      setUploadRetry(null);
      setNotice(client ? "Arquivo enviado para processamento OCR." : "Arquivo adicionado à demonstração.");
      setSelected(doc);
      setRevision((value) => value + 1);
    } catch (err) {
      if (err instanceof InterruptedUpload) setUploadRetry({ file, folderId: targetFolder, id: err.sessionId });
      setNotice("");
      throw err;
    }
  }

  async function pickFile() {
    await perform(async () => {
      const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
      if (result.canceled) return;
      const asset = result.assets[0];
      const info = await FileSystem.getInfoAsync(asset.uri);
      if (!info.exists) throw new Error("Arquivo indisponível.");
      await upload({ uri: asset.uri, size: info.size, name: asset.name,
        mimeType: asset.mimeType ?? "application/octet-stream" }, folderId);
    });
  }

  async function toggleOffline(doc: DocumentItem) {
    if (!root) return;
    const existing = offline.find((entry) => entry.document.id === doc.id);
    const metadata = `${root}${encodeURIComponent(doc.id)}.json`;
    if (existing) {
      await FileSystem.deleteAsync(metadata, { idempotent: true });
      await FileSystem.deleteAsync(existing.uri, { idempotent: true });
    } else {
      await FileSystem.makeDirectoryAsync(root, { intermediates: true });
      const uri = `${root}${encodeURIComponent(doc.id)}.data`;
      try {
        if (client) await client.keepOffline(doc, uri);
        else await FileSystem.writeAsStringAsync(uri, doc.ocrText);
        await FileSystem.writeAsStringAsync(metadata, JSON.stringify({ document: doc, uri }));
      } catch (err) {
        await FileSystem.deleteAsync(uri, { idempotent: true });
        throw err;
      }
    }
    setOffline(await listOffline(root));
  }

  function signOut() {
    void perform(async () => {
      if (session) {
        if (root) await FileSystem.deleteAsync(root, { idempotent: true });
        await forgetSession();
      }
      setSession(null);
      setDemo(false);
      setDocs([]);
      setQuery("");
      setFolderId(null);
      setOnlyOffline(false);
      setSelected(null);
      setUploadRetry(null);
      setNotice("");
    });
  }

  let screen: ReactNode = <ActivityIndicator />;
  if (!loadingSession && !session && !demo) screen = <ScrollView contentContainerStyle={styles.body}>
    <Text style={styles.heading}>Arquivoteca</Text>
    <Text style={styles.muted}>Conecte-se ao seu Homelab para acessar seus arquivos.</Text>
    <Action title="Ler QR Code" primary disabled={busy} onPress={() => setCamera("qr")} />
    <TextInput accessibilityLabel="Link de convite" placeholder="Cole o link de convite" style={styles.input}
      autoCapitalize="none" autoCorrect={false} value={link} onChangeText={setLink} />
    <TextInput accessibilityLabel="Nome do aparelho" placeholder="Nome do aparelho" style={styles.input}
      value={deviceName} onChangeText={setDeviceName} />
    <Action title="Parear com o link" disabled={busy || !link.trim()} onPress={() => pair(link)} />
    {busy && <ActivityIndicator />}
    {code ? <Text accessibilityLiveRegion="polite" style={styles.subheading}>Confirme no Homelab · {code}</Text> : null}
    <Action title="Modo Demonstração" disabled={busy} onPress={() => { setError(""); setDemo(true); }} />
    <Action title={advanced ? "Recolher avançado" : "Avançado"} onPress={() => setAdvanced(!advanced)} />
    {advanced && <>
      <TextInput accessibilityLabel="URL HTTPS do servidor" placeholder="https://arquivos.example.org" style={styles.input}
        autoCapitalize="none" autoCorrect={false} value={address} onChangeText={setAddress} />
      <TextInput accessibilityLabel="Token do aparelho" placeholder="Token do aparelho" style={styles.input}
        autoCapitalize="none" secureTextEntry value={token} onChangeText={setToken} />
      <TextInput accessibilityLabel="Fingerprint para LAN" placeholder="Fingerprint SHA-256 para LAN" style={styles.input}
        autoCapitalize="none" autoCorrect={false} value={fingerprint} onChangeText={setFingerprint} />
      <Action title="Conectar manualmente" disabled={busy || !address.trim() || !token.trim()} onPress={() =>
        void perform(async () => {
          setSession(await connectManually(address.trim(), token.trim(), fingerprint));
          setToken("");
        })} />
    </>}
    {error ? <Text accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
    <Action title="Sobre e licenças" onPress={() => setAbout(true)} />
  </ScrollView>;

  if (!loadingSession && (session || demo)) screen = <View style={styles.body}>
    <Text style={styles.heading}>Arquivoteca</Text>
    <Text style={styles.muted}>{session?.name ?? "Modo Demonstração"}</Text>
    <TextInput accessibilityLabel="Buscar documentos" style={styles.input} placeholder="Buscar por arquivo ou conteúdo"
      value={query} onChangeText={setQuery} />
    <View style={styles.row}>
      <Action title="Arquivos" primary={!onlyOffline && !folderId} onPress={() => { setOnlyOffline(false); setFolderId(null); }} />
      <Action title={`Offline (${offline.length})`} primary={onlyOffline} onPress={() => setOnlyOffline(true)} />
      <Action title="Atualizar" onPress={() => { setError(""); setRevision((value) => value + 1); }} />
    </View>
    {!onlyOffline && folders.length > 0 && <View style={styles.row}>{folders.map((folder) =>
      <Action key={folder.id} title={folder.path} primary={folderId === folder.id} onPress={() => setFolderId(folder.id)} />,
    )}</View>}
    <View style={styles.row}>
      <Action title="Enviar arquivo" disabled={busy} onPress={() => void pickFile()} />
      <Action title="Digitalizar" primary disabled={busy} onPress={() => setCamera("document")} />
      {uploadRetry && <Action title="Retomar envio" disabled={busy} onPress={() =>
        void perform(() => upload(uploadRetry.file, uploadRetry.folderId, uploadRetry.id))} />}
    </View>
    {notice ? <Text accessibilityLiveRegion="polite" style={styles.muted}>{notice}</Text> : null}
    {busy && <ActivityIndicator />}
    {error ? <Text accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
    <FlatList data={onlyOffline
      ? offline.map((entry) => entry.document).filter((item) => item.name.toLowerCase().includes(query.trim().toLowerCase()))
      : docs} keyExtractor={(doc) => doc.id} style={styles.list}
      ListEmptyComponent={<Text style={styles.muted}>Nenhum documento nesta lista.</Text>}
      renderItem={({ item }) => <Pressable accessibilityRole="button" onPress={() => setSelected(item)} style={styles.file}>
        <Text style={styles.subheading}>{item.name}</Text>
        <Text numberOfLines={2} style={styles.muted}>{item.summary || `OCR ${item.ocrStatus}`}</Text>
      </Pressable>} />
    <View style={styles.row}>
      <Action title="Sobre e licenças" onPress={() => setAbout(true)} />
      <Action title={demo ? "Sair da demonstração" : "Desconectar"} disabled={busy} onPress={signOut} />
    </View>
  </View>;

  return <SafeAreaView style={styles.screen}>
    <StatusBar style="light" translucent backgroundColor="transparent" />
    {screen}
    {camera && <CameraDialog mode={camera} onCancel={() => setCamera(null)} onQr={(uri) => { setCamera(null); pair(uri); }}
      onCapture={(file) => { setCamera(null); void perform(() => upload(file, folderId)); }} />}
    {selected && <DocumentView key={selected.id} doc={selected} client={client} onClose={() => setSelected(null)}
      cached={offline.find((entry) => entry.document.id === selected.id)} onOffline={() => toggleOffline(selected)} />}
    <ScreenModal visible={about} onClose={() => setAbout(false)}>
      <View style={styles.body}>
        <Text style={styles.heading}>Sobre e licenças</Text>
        <Text style={styles.label}>Arquivoteca · GNU AGPL-3.0-or-later</Text>
        {Object.entries({ "Código-fonte": "", "Licenças de terceiros": "/blob/main/THIRD-PARTY-NOTICES.md",
          "Privacidade": "/blob/main/PRIVACY_POLICY.md" }).map(([name, path]) =>
          <Action key={name} title={name} onPress={() => void Linking.openURL(`https://github.com/BarretoDiego/arquivoteca${path}`)} />)}
        <Action title="Fechar" onPress={() => setAbout(false)} />
      </View>
    </ScreenModal>
  </SafeAreaView>;
}

export default function App() {
  return <SafeAreaProvider initialMetrics={initialWindowMetrics}><Arquivoteca /></SafeAreaProvider>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#141c1b" },
  body: { flexGrow: 1, padding: 20, gap: 12 },
  heading: { color: "#f2f8f4", fontWeight: "700", fontSize: 28 },
  subheading: { color: "#f2f8f4", fontWeight: "600", fontSize: 17 },
  muted: { color: "#acbdb7", fontSize: 14 },
  label: { color: "#e5eee9", fontSize: 15 },
  primaryLabel: { color: "#11221c", fontSize: 15, fontWeight: "600" },
  action: { borderColor: "#506860", borderWidth: 1, borderRadius: 10, paddingHorizontal: 12,
    paddingVertical: 10, minHeight: 44, justifyContent: "center", backgroundColor: "#20332d" },
  primary: { backgroundColor: "#b6e5cd", borderColor: "#b6e5cd" },
  disabled: { opacity: 0.5 },
  input: { backgroundColor: "#24332e", color: "#f2f8f4", borderColor: "#506860", borderWidth: 1,
    borderRadius: 10, padding: 12, minHeight: 44 },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  list: { flex: 1 },
  file: { borderBottomColor: "#506860", borderBottomWidth: 1, paddingVertical: 13, gap: 5 },
  error: { color: "#ffb7ac", fontSize: 14 },
  camera: { flex: 1, minHeight: 280 },
  previewImage: { width: "100%", height: 480, backgroundColor: "#24332e" },
});
