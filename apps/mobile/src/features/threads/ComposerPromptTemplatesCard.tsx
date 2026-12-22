import type { EnvironmentId, PromptTemplate } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function ComposerPromptTemplatesButton(props: {
  readonly open: boolean;
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { scale } = useAndroidControlSizing();
  return (
    <Pressable
      accessibilityLabel={gt`Message templates`}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled, selected: props.open }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
      onPress={props.onToggle}
    >
      <SymbolView
        name="doc.text"
        size={Math.round((props.size === "large" ? 22 : 18) * scale)}
        weight="regular"
        tintColorClassName={props.open ? "accent-icon" : "accent-icon-muted"}
        type="monochrome"
      />
    </Pressable>
  );
}

export function ComposerPromptTemplatesCard(props: {
  readonly environmentId: EnvironmentId;
  readonly onInsert: (content: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const templates = settings?.promptTemplates ?? [];
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [addingDraft, setAddingDraft] = useState(false);
  const [newContent, setNewContent] = useState("");
  const nextIdRef = useRef(0);

  const persistTemplateChanges = (changes: {
    readonly upsert?: ReadonlyArray<PromptTemplate>;
    readonly remove?: ReadonlyArray<string>;
  }) => {
    void updateSettings({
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
    <GlassSurface
      glassEffectStyle="clear"
      tintColorClassName="accent-glass-surface"
      style={{ borderRadius: 16, overflow: "hidden" }}
    >
      <View
        className="flex-row items-center justify-between border-border px-3.5 py-2.5"
        style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
      >
        <View className="flex-row items-center gap-2">
          <SymbolView
            name="doc.text"
            size={14}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
          <Text className="text-sm font-t3-medium text-foreground">{gt`Message templates`}</Text>
          <Pressable
            accessibilityLabel={gt`Add template`}
            accessibilityRole="button"
            onPress={handleStartAdd}
            className="size-6 items-center justify-center rounded-full active:opacity-60"
          >
            <SymbolView
              name="plus"
              size={14}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
            />
          </Pressable>
        </View>
        <View className="flex-row items-center gap-2">
          {templates.length > 0 ? (
            <Text className="text-xs text-foreground-muted">{templates.length}</Text>
          ) : null}
          <Pressable
            accessibilityLabel={gt`Close`}
            accessibilityRole="button"
            onPress={props.onClose}
            className="size-6 items-center justify-center rounded-full active:opacity-60"
          >
            <SymbolView
              name="xmark"
              size={13}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
            />
          </Pressable>
        </View>
      </View>

      <ScrollView
        className="max-h-[280px]"
        keyboardShouldPersistTaps="always"
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-2 px-3.5 py-2.5">
          {templates.length === 0 && !addingDraft ? (
            <Text className="text-xs text-foreground-muted">{gt`Tap + to add a template`}</Text>
          ) : null}
          {templates.map((template) => {
            const isEditing = editingId === template.id;
            return (
              <View key={template.id}>
                {isEditing ? (
                  <View className="gap-2">
                    <TextInput
                      multiline
                      autoFocus
                      spellCheck={false}
                      autoCorrect={false}
                      value={editingContent}
                      placeholder={gt`Enter template message...`}
                      onChangeText={setEditingContent}
                      textAlignVertical="top"
                      className="min-h-[112px] rounded-xl border border-primary/60 bg-background/80 px-3 py-2 text-sm text-foreground"
                    />
                    <View className="flex-row justify-end gap-2">
                      <Button
                        label={gt`Cancel`}
                        tone="text"
                        size="compact"
                        onPress={() => {
                          setEditingId(null);
                          setEditingContent("");
                        }}
                      />
                      <Button
                        label={gt`Save`}
                        size="compact"
                        disabled={editingContent.trim().length === 0}
                        onPress={() => handleCommitEdit(template.id)}
                      />
                    </View>
                  </View>
                ) : (
                  <View className="flex-row items-start gap-2">
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => props.onInsert(template.content)}
                      className="min-w-0 flex-1 rounded-lg px-2 py-1.5 active:opacity-60"
                    >
                      <Text className="text-sm text-foreground" numberOfLines={3}>
                        {template.content}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityLabel={gt`Edit template`}
                      accessibilityRole="button"
                      onPress={() => handleStartEdit(template)}
                      className="size-7 items-center justify-center rounded-full active:opacity-60"
                    >
                      <SymbolView
                        name="pencil"
                        size={13}
                        tintColorClassName="accent-icon-subtle"
                        type="monochrome"
                      />
                    </Pressable>
                    <Pressable
                      accessibilityLabel={gt`Delete template`}
                      accessibilityRole="button"
                      onPress={() => handleDelete(template.id)}
                      className="size-7 items-center justify-center rounded-full active:opacity-60"
                    >
                      <SymbolView
                        name="trash"
                        size={13}
                        tintColorClassName="accent-danger"
                        type="monochrome"
                      />
                    </Pressable>
                  </View>
                )}
              </View>
            );
          })}
          {addingDraft ? (
            <View className="gap-2 pt-1">
              <TextInput
                multiline
                autoFocus
                spellCheck={false}
                autoCorrect={false}
                value={newContent}
                placeholder={gt`Enter template message...`}
                onChangeText={setNewContent}
                textAlignVertical="top"
                className="min-h-[112px] rounded-xl border border-primary/60 bg-background/80 px-3 py-2 text-sm text-foreground"
              />
              <View className="flex-row justify-end gap-2">
                <Button
                  label={gt`Cancel`}
                  tone="text"
                  size="compact"
                  onPress={() => {
                    setAddingDraft(false);
                    setNewContent("");
                  }}
                />
                <Button
                  label={gt`Save`}
                  size="compact"
                  disabled={newContent.trim().length === 0}
                  onPress={handleCommitNew}
                />
              </View>
            </View>
          ) : null}
        </View>
      </ScrollView>
    </GlassSurface>
  );
}
