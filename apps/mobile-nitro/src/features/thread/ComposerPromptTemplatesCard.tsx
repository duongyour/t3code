import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PromptTemplate } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function ComposerPromptTemplatesButton(props: {
  readonly size: number;
  readonly open: boolean;
  readonly enabled: boolean;
  readonly onToggle: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (props.enabled) props.onToggle();
      }}
      layout={{
        width: props.size,
        height: props.size,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Icon
        name="doc.text"
        size={18}
        color={!props.enabled ? theme.tertiary : props.open ? theme.foreground : theme.iconSubtle}
      />
    </Pressable>
  );
}

export function ComposerPromptTemplatesCard(props: {
  readonly environmentId: EnvironmentId;
  readonly onInsert: (content: string) => void;
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const templates = settings?.promptTemplates ?? [];
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [addingDraft, setAddingDraft] = useState(false);
  const [newContent, setNewContent] = useState("");
  const nextIdRef = useRef(0);

  const persistTemplateChanges = (changes: {
    readonly upsert?: ReadonlyArray<PromptTemplate>;
    readonly remove?: ReadonlyArray<string>;
  }) => {
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId: props.environmentId,
      input: { patch: { promptTemplateChanges: changes } },
    });
  };

  const handleStartAdd = () => {
    setEditingId(null);
    setEditingContent("");
    setAddingDraft(true);
    setNewContent("");
  };

  const handleCommitNew = () => {
    const content = newContent;
    setAddingDraft(false);
    setNewContent("");
    if (content.trim().length === 0) return;
    nextIdRef.current += 1;
    const id = `tpl-${Date.now().toString(36)}-${nextIdRef.current}-${Math.random().toString(36).slice(2, 6)}`;
    persistTemplateChanges({ upsert: [{ id, content }] });
  };

  const handleStartEdit = (template: PromptTemplate) => {
    setAddingDraft(false);
    setNewContent("");
    setEditingId(template.id);
    setEditingContent(template.content);
  };

  const handleCommitEdit = (id: string) => {
    const content = editingContent;
    setEditingId(null);
    setEditingContent("");
    if (content.trim().length === 0) return;
    persistTemplateChanges({ upsert: [{ id, content }] });
  };

  const handleDelete = (id: string) => {
    persistTemplateChanges({ remove: [id] });
    if (editingId === id) {
      setEditingId(null);
      setEditingContent("");
    }
  };

  return (
    <View
      style={{
        cornerRadius: 16,
        ...(Platform.OS === "android"
          ? { background: theme.glassFallback, borderWidth: 1, borderColor: theme.border }
          : {}),
      }}
      layout={{ overflow: "hidden" }}
    >
      {Platform.OS === "android" ? null : (
        <LiquidGlassView
          effect="clear"
          tintColor={theme.glassSurface}
          interactive={false}
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
      )}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingLeft: 14,
          paddingRight: 10,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="doc.text" size={14} color={theme.iconSubtle} />
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg("Message templates"))}
          </Text>
          <Pressable
            onPress={handleStartAdd}
            layout={{ width: 26, height: 26, justifyContent: "center", alignItems: "center" }}
          >
            <Icon name="plus" size={14} color={theme.iconSubtle} />
          </Pressable>
        </View>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {templates.length > 0 ? (
            <Text fontSize={12} color={theme.muted}>
              {String(templates.length)}
            </Text>
          ) : null}
          <Pressable
            onPress={props.onClose}
            layout={{ width: 26, height: 26, justifyContent: "center", alignItems: "center" }}
          >
            <Icon name="xmark" size={13} color={theme.iconSubtle} />
          </Pressable>
        </View>
      </View>
      <View layout={{ height: 0.5 }} style={{ background: theme.border }} />
      <ScrollView layout={{ flex: undefined, maxHeight: 280 }}>
        <ScrollViewContent>
          <View
            layout={{
              gap: 8,
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 10,
              paddingBottom: 10,
            }}
          >
            {templates.length === 0 && !addingDraft ? (
              <Text fontSize={12} color={theme.muted}>
                {m(msg("Tap + to add a template"))}
              </Text>
            ) : null}
            {templates.map((template) => {
              const isEditing = editingId === template.id;
              return (
                <View key={template.id}>
                  {isEditing ? (
                    <View layout={{ gap: 8 }}>
                      <View
                        layout={{
                          paddingLeft: 10,
                          paddingRight: 10,
                          paddingTop: 8,
                          paddingBottom: 8,
                        }}
                        style={{
                          cornerRadius: 12,
                          background: theme.groupedCard,
                        }}
                      >
                        <TextInput
                          defaultValue={editingContent}
                          multiline
                          placeholder={m(msg("Enter template message..."))}
                          onTextChanged={(change) => setEditingContent(change.text)}
                          layout={{ minHeight: 112 }}
                        />
                      </View>
                      <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 10 }}>
                        <Pressable
                          onPress={() => {
                            setEditingId(null);
                            setEditingContent("");
                          }}
                          layout={{
                            paddingLeft: 10,
                            paddingRight: 10,
                            paddingTop: 6,
                            paddingBottom: 6,
                          }}
                        >
                          <Text fontSize={13} color={theme.muted}>
                            {m(msg("Cancel"))}
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={editingContent.trim().length === 0}
                          onPress={() => {
                            if (editingContent.trim().length > 0) handleCommitEdit(template.id);
                          }}
                          layout={{
                            paddingLeft: 12,
                            paddingRight: 12,
                            paddingTop: 6,
                            paddingBottom: 6,
                          }}
                          style={{
                            cornerRadius: 8,
                            background:
                              editingContent.trim().length > 0
                                ? theme.prominentAction
                                : theme.groupedCard,
                          }}
                        >
                          <Text
                            fontSize={13}
                            fontWeight="medium"
                            color={
                              editingContent.trim().length > 0 ? theme.foreground : theme.muted
                            }
                          >
                            {m(msg("Save"))}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : (
                    <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                      <Pressable
                        onPress={() => props.onInsert(template.content)}
                        layout={{ flex: 1, minWidth: 0, paddingTop: 4, paddingBottom: 4 }}
                      >
                        <Text fontSize={14} color={theme.foreground} numberOfLines={3}>
                          {template.content}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => handleStartEdit(template)}
                        layout={{
                          width: 28,
                          height: 28,
                          justifyContent: "center",
                          alignItems: "center",
                        }}
                      >
                        <Icon name="pencil" size={13} color={theme.iconSubtle} />
                      </Pressable>
                      <Pressable
                        onPress={() => handleDelete(template.id)}
                        layout={{
                          width: 28,
                          height: 28,
                          justifyContent: "center",
                          alignItems: "center",
                        }}
                      >
                        <Icon name="trash" size={13} color={theme.danger} />
                      </Pressable>
                    </View>
                  )}
                </View>
              );
            })}
            {addingDraft ? (
              <View layout={{ gap: 8 }}>
                <View
                  layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 8 }}
                  style={{
                    cornerRadius: 12,
                    background: theme.groupedCard,
                  }}
                >
                  <TextInput
                    defaultValue={newContent}
                    multiline
                    placeholder={m(msg("Enter template message..."))}
                    onTextChanged={(change) => setNewContent(change.text)}
                    layout={{ minHeight: 112 }}
                  />
                </View>
                <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 10 }}>
                  <Pressable
                    onPress={() => {
                      setAddingDraft(false);
                      setNewContent("");
                    }}
                    layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6 }}
                  >
                    <Text fontSize={13} color={theme.muted}>
                      {m(msg("Cancel"))}
                    </Text>
                  </Pressable>
                  <Pressable
                    disabled={newContent.trim().length === 0}
                    onPress={() => {
                      if (newContent.trim().length > 0) handleCommitNew();
                    }}
                    layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
                    style={{
                      cornerRadius: 8,
                      background:
                        newContent.trim().length > 0 ? theme.prominentAction : theme.groupedCard,
                    }}
                  >
                    <Text
                      fontSize={13}
                      fontWeight="medium"
                      color={newContent.trim().length > 0 ? theme.foreground : theme.muted}
                    >
                      {m(msg("Save"))}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
          </View>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
