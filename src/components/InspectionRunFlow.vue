<script setup lang="ts">
/**
 * 流程式进度视图：一轮执行按项渲染节点流——按勾连组/组件分组，节点间以
 * 连线（箭头）串联，节点着色：通过=绿 / 异常=红 / 未巡=灰 / 执行中=动效 /
 * 待执行=浅灰描边。消费引擎事件流的运行快照（props.run 由主页 composable
 * 实时更新），跑完在头部给本轮汇总计数。结构清晰优先，不做流程图工具级还原。
 */
import { computed } from 'vue'
import type {
  InspectionItemRun,
  InspectionRun
} from '../../electron/services/inspection-pack/inspection-engine'

const props = defineProps<{ run: InspectionRun }>()

interface FlowGroup {
  key: string
  label: string
  items: InspectionItemRun[]
}

/** 分组口径：勾连组单独成组（拼合判定要整组看），其余按组件分组。 */
const groups = computed<FlowGroup[]>(() => {
  const byKey = new Map<string, FlowGroup>()
  for (const item of props.run.items) {
    const key = item.joinGroup ? `join:${item.joinGroup}` : `comp:${item.component}`
    const label = item.joinGroup ? `勾连组 ${item.joinGroup}` : `组件 ${item.component}`
    if (!byKey.has(key)) byKey.set(key, { key, label, items: [] })
    byKey.get(key)!.items.push(item)
  }
  return [...byKey.values()]
})

const statusLabel: Record<InspectionItemRun['status'], string> = {
  pending: '待执行',
  running: '执行中',
  passed: '通过',
  abnormal: '异常',
  'not-inspected': '未巡'
}

const reasonLabel: Record<string, string> = {
  'pending-authorization': '待授权',
  timeout: '超时跳过',
  'dependency-not-inspected': '依赖未巡',
  'join-manual-review': '待人工拼合',
  'executor-error': '执行失败',
  disabled: '停用',
  'not-in-plan': '不在本套餐'
}
</script>

<template>
  <div class="run-flow">
    <div class="run-flow-head">
      <span class="run-title">
        {{ run.packageName }} · {{ run.planLabel }}
        <span v-if="run.planRecommended" class="plan-auto">（时点推荐）</span>
      </span>
      <span class="run-summary">
        应巡 {{ run.summary.planned }} / 通过 <b class="ok">{{ run.summary.passed }}</b> / 异常
        <b class="bad">{{ run.summary.abnormal }}</b> / 未巡
        <b class="skip">{{ run.summary.notInspected }}</b>
        <span v-if="run.status === 'running'">（执行中 {{ run.summary.running }}）</span>
        <span v-else>（本轮已结束）</span>
      </span>
    </div>
    <div v-for="group in groups" :key="group.key" class="flow-group">
      <div class="flow-group-label">{{ group.label }}</div>
      <div class="flow-nodes">
        <template v-for="(item, idx) in group.items" :key="item.itemId">
          <span v-if="idx > 0" class="flow-link">→</span>
          <div class="flow-node" :class="`st-${item.status}`" :title="item.detail || item.name">
            <div class="node-name">{{ item.itemId }} {{ item.name }}</div>
            <div class="node-status">
              {{ statusLabel[item.status]
              }}<span v-if="item.status === 'not-inspected' && item.reason">
                · {{ reasonLabel[item.reason] ?? item.reason }}</span
              >
            </div>
            <div v-if="item.detail" class="node-detail">{{ item.detail }}</div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.run-flow {
  border: 1px solid var(--border-color, #d9d9d9);
  border-radius: 8px;
  padding: 12px;
  margin-top: 12px;
}
.run-flow-head {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}
.run-title {
  font-weight: 600;
}
.plan-auto {
  font-weight: 400;
  opacity: 0.7;
  font-size: 12px;
}
.run-summary .ok {
  color: #389e0d;
}
.run-summary .bad {
  color: #cf1322;
}
.run-summary .skip {
  color: #8c8c8c;
}
.flow-group {
  margin-bottom: 10px;
}
.flow-group-label {
  font-size: 12px;
  opacity: 0.75;
  margin-bottom: 6px;
}
.flow-nodes {
  display: flex;
  flex-wrap: wrap;
  align-items: stretch;
  gap: 6px;
}
.flow-link {
  align-self: center;
  opacity: 0.5;
}
.flow-node {
  border: 1.5px solid #bfbfbf;
  border-radius: 6px;
  padding: 6px 8px;
  min-width: 130px;
  max-width: 240px;
  font-size: 12px;
}
.flow-node .node-name {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.flow-node .node-detail {
  opacity: 0.75;
  margin-top: 2px;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.flow-node.st-passed {
  border-color: #52c41a;
  background: rgba(82, 196, 26, 0.08);
}
.flow-node.st-abnormal {
  border-color: #ff4d4f;
  background: rgba(255, 77, 79, 0.08);
}
.flow-node.st-not-inspected {
  border-color: #bfbfbf;
  background: rgba(140, 140, 140, 0.1);
  color: #595959;
}
.flow-node.st-pending {
  border-style: dashed;
  opacity: 0.75;
}
.flow-node.st-running {
  border-color: #1677ff;
  animation: node-pulse 1.2s ease-in-out infinite;
}
@keyframes node-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(22, 119, 255, 0.35);
  }
  50% {
    box-shadow: 0 0 0 5px rgba(22, 119, 255, 0);
  }
}
</style>
