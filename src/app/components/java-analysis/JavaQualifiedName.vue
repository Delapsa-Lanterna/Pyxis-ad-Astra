<template>
  <span class="ui-text-path"
    ><template v-for="(part, index) in name.split(/(?<=\.)/)" :key="index"><wbr v-if="index" />{{ part }}</template></span
  >
</template>
<script setup lang="ts">
defineProps<{ name: string }>();
</script>
