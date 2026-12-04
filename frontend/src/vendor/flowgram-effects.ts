/**
 * Copyright (c) 2025 Bytedance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 * Adapted from @flowgram.ai/form-materials 1.0.15:
 * effects/provide-json-schema-outputs and effects/sync-variable-title.
 * The product catalogue provides the output schema; label is the product title field.
 */
import { JsonSchemaUtils, type IJsonSchema } from "@flowgram.ai/json-schema";
import {
  ASTFactory,
  createEffectFromVariableProvider,
  DataEvent,
  FlowNodeVariableData,
  type EffectOptions,
  type Effect,
} from "@flowgram.ai/free-layout-editor";
import { normalizeSchema } from "../node-model";

export function outputEffects(
  schema: Record<string, unknown>
): EffectOptions[] {
  return createEffectFromVariableProvider({
    parse: (_value, ctx) => [
      ASTFactory.createVariableDeclaration({
        key: ctx.node.id,
        meta: { title: ctx.node.form?.getValueIn("label") || ctx.node.id },
        type: JsonSchemaUtils.schemaToAST(
          normalizeSchema(schema) as IJsonSchema
        ),
      }),
    ],
  });
}
export const syncVariableLabel: EffectOptions[] = [
  {
    event: DataEvent.onValueChange,
    effect: (({ value, context }) => {
      context.node
        .getData(FlowNodeVariableData)
        .allScopes.forEach((scope) =>
          scope.output.variables.forEach((variable) =>
            variable.updateMeta({
              ...variable.meta,
              title: value || context.node.id,
            })
          )
        );
    }) as Effect,
  },
];
