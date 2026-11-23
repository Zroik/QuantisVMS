<template>
  <div class="timeline-view app">
    <!-- Breadcrumb Trail -->
    <p class="crumb">
      <span>Quantis</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
      <b>{{ t('nav.playback') }}</b>
    </p>

    <!-- Zero-Camera Empty State Banner -->
    <div v-if="!hasCameras" class="empty-banner rv" role="status">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M23 7l-7 5 7 5zM1 5h15v14H1z" />
        <path d="M4 4l16 16" />
      </svg>
      <div>
        <b>{{ t('timeline.noCamerasConnected') }}</b>
        <p>
          {{ t('timeline.addCameraPrompt') }}
          <router-link v-if="authStore.user?.role !== 'viewer'" :to="{ name: 'configuration' }">
            {{ t('nav.configuration') }}
          </router-link>
          <span v-else>{{ t('nav.configuration') }}</span>.
        </p>
      </div>
    </div>

    <!-- Header Section with Realtime Status Chip -->
    <div class="hd">
      <h1>{{ t('nav.playback') }}</h1>
      <div class="chip" aria-live="off">
        <i class="dot pulse"></i>
        <b class="mono">{{ liveServerClock }}</b>
        <hr />
        <div>
          <b>{{ t('timeline.syncLive') }}</b>
          <small>{{ t('timeline.syncLiveSub') }}</small>
        </div>
      </div>
    </div>

    <!-- Camera Selection & Refresh Bar -->
    <div class="cam-bar card rv" style="--i:0;">
      <div class="cam-bar-info">
        <span class="ico" style="width: 34px; height: 34px;">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M23 7l-7 5 7 5zM1 5h15v14H1z" /></svg>
        </span>
        <div>
          <span class="eb">{{ t('timeline.selectedCamera') }}</span>
          <strong class="cam-title">{{ currentCameraName }}</strong>
        </div>
      </div>

      <div class="cam-bar-actions">
        <select
          class="sel mono"
          :aria-label="t('timeline.selectCamera')"
          v-model="selectedCamId"
          :disabled="!hasCameras"
          @change="onCameraChange"
        >
          <option v-if="!hasCameras" :value="0">{{ t('timeline.noCameras') }}</option>
          <option v-for="cam in camerasStore.cameras" :key="cam.id" :value="cam.id">
            {{ cam.name }}
          </option>
        </select>

        <button
          class="btn o s"
          type="button"
          :title="t('timeline.refreshTooltip')"
          :disabled="!hasCameras"
          @click="() => fetchRecordings()"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5" /></svg>
          <span>{{ t('timeline.refresh') }}</span>
        </button>
      </div>
    </div>

    <!-- Hero Summary Card with Stacked Disk Usage -->
    <article class="card hero rv" style="--i:1; margin-bottom: 16px;">
      <p class="eb">{{ t('timeline.heroEyebrow') }}</p>
      <h2>{{ t('timeline.segmentPrefix') }} #{{ activeRecording ? activeRecording.id : '-' }} · {{ currentCameraName }}</h2>
      <p v-if="activeRecording">
        {{ t('timeline.producedAt') }} <b>{{ formatDateTime(activeRecording.started_at) }}</b>
        {{ t('timeline.withDuration') }} <b>{{ formatDuration(activeRecording.duration_sec) }}</b>.
        {{ t('timeline.rawSize') }} <b>{{ formatBytes(activeRecording?.raw_size_bytes) }}</b>
        {{ t('timeline.compressedTo') }}
        <b>{{ activeRecording?.compressed_size_bytes ? formatBytes(activeRecording.compressed_size_bytes) : t('timeline.notFinished') }}</b>
        {{ t('timeline.vmafBased') }}.
      </p>
      <p v-else>{{ t('timeline.noActiveSegment') }}</p>

      <!-- Quick Action Buttons -->
      <div class="acts">
        <button class="btn p" type="button" :disabled="!isPlayerReady" @click="captureSnapshot">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>
          <span>{{ t('timeline.captureSnapshot') }} ({{ snapshotExtLabel }})</span>
        </button>
        <button class="btn o" type="button" :disabled="!activeRecording" @click="downloadVideo">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg>
          <span>{{ t('timeline.downloadMp4') }}</span>
        </button>

        <div class="seg" role="group" :aria-label="t('timeline.streamModeLabel')" style="margin-left: auto;">
          <button
            type="button"
            :aria-pressed="streamMode === 'compressed'"
            :disabled="!isCurrentRecordingCompressed"
            :title="!isCurrentRecordingCompressed ? t('timeline.streamModeUncompressedTooltip') : t('timeline.streamModeCompressed')"
            @click="setStreamMode('compressed')"
          >
            {{ t('timeline.streamModeCompressed') }}
          </button>
          <button
            type="button"
            :aria-pressed="streamMode === 'raw'"
            :disabled="!isCurrentRecordingRawAvailable"
            :title="!isCurrentRecordingRawAvailable ? t('timeline.rawDeletedTooltip') : t('timeline.streamModeRaw')"
            @click="setStreamMode('raw')"
          >
            {{ t('timeline.streamModeRaw') }}
          </button>
        </div>
      </div>

      <!-- Segment Storage Breakdown Stack -->
      <div class="ch" style="margin-bottom: 10px; margin-top: 10px;">
        <span class="ico">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></svg>
        </span>
        <div style="flex: 1;">
          <h2>{{ t('timeline.compressionRatio') }}</h2>
          <p>{{ t('timeline.storageEfficiency') }}</p>
        </div>
        <div style="text-align: right;">
          <b style="font-size: 20px; color: var(--iris); letter-spacing: -.02em;">
            {{ compressionRatioStr }}
          </b>
          <p class="mono">{{ formatBytes(currentFileSizeBytes) }} {{ t('timeline.activeBadge') }}</p>
        </div>
      </div>

      <div class="ratio-bars" role="img" :aria-label="t('timeline.compressionRatio')">
        <div class="ratio-row">
          <span class="mono">{{ t('timeline.rawPrefix') }}</span>
          <div class="m"><b :style="{ width: `${rawRatioPct}%`, background: 'var(--coral)' }"></b></div>
        </div>
        <div class="ratio-row">
          <span class="mono">{{ t('timeline.compPrefix') }}</span>
          <div class="m"><b :style="{ width: `${compRatioPct}%`, background: 'var(--iris)' }"></b></div>
        </div>
      </div>

      <div class="leg">
        <div>
          <span><i style="background: var(--coral);"></i>{{ t('timeline.rawFile') }}</span>
          <b>{{ formatBytes(activeRecording?.raw_size_bytes) }}</b>
        </div>
        <div>
          <span><i style="background: var(--iris);"></i>{{ t('timeline.compressedFile') }}</span>
          <b>{{ activeRecording?.compressed_size_bytes && isCurrentRecordingCompressed ? formatBytes(activeRecording.compressed_size_bytes) : '-' }}</b>
        </div>
        <div>
          <span><i :style="{ background: vmafIndicatorColor }"></i>{{ t('timeline.vmafQuality') }}</span>
          <b :style="{ color: vmafIndicatorColor }">{{ vmafScoreText }}</b>
        </div>
        <div>
          <span><i style="background: var(--mu);"></i>{{ t('timeline.nodeStatus') }}</span>
          <b style="color: var(--iris);">{{ activeRecording?.status || 'RAW' }}</b>
        </div>
      </div>
    </article>

    <!-- Forensic Video Player & Jog Shuttle Card -->
    <article class="card rv" style="--i:2; margin-bottom: 16px;">
      <div class="ch">
        <span class="ico">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2" stroke-width="1.8"/><path d="M8 21h8M12 17v4" stroke-width="1.8"/></svg>
        </span>
        <div style="flex: 1;">
          <h2>{{ t('timeline.playerTitle') }}</h2>
          <p class="mono">{{ t('timeline.playerSub') }}</p>
        </div>

        <div style="display: flex; align-items: center; gap: 8px;">
          <span class="pill" :class="{ warn: !isPlaying }">
            ● {{ isPlaying ? t('timeline.playing') : t('timeline.paused') }} ({{ playbackRate }}x)
          </span>
          <button class="btn o s" type="button" @click="toggleFullscreen" :title="`${t('timeline.fullscreen')} (F)`">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>
            <span>{{ t('timeline.fullscreen') }}</span>
          </button>
        </div>
      </div>

      <!-- Player Frame -->
      <div class="player-wrapper" ref="playerContainerRef">
        <video
          v-if="videoPlaybackUrl"
          ref="playbackVideoRef"
          class="video-el"
          :style="timelineVideoStyle"
          playsinline
          preload="metadata"
          :src="videoPlaybackUrl"
          @timeupdate="onTimeUpdate"
          @loadedmetadata="onLoadedMetadata"
          @error="onVideoError"
          @ended="onVideoEnded"
          @play="isPlaying = true"
          @pause="isPlaying = false"
          @click="togglePlay"
        ></video>
        <div v-else-if="!videoError" class="video-empty-state">
          {{
            !hasCameras
              ? t('timeline.emptyNoCameras')
              : !hasRecordings
                ? t('timeline.emptyNoRecordings')
                : isTicketLoading
                  ? t('common.loading')
                  : t('timeline.emptySelectSegment')
          }}
        </div>

        <!-- Top Chip Overlay (Flat Surface, Zero Backdrop Blur) -->
        <div class="player-chip mono" :class="{ on: isPlaying }">
          <i class="player-beacon"></i>
          <span>{{ isPlaying ? t('timeline.playingUpper') : t('timeline.pausedUpper') }}</span>
          <s>|</s>
          <span>{{ playbackRate }}x</span>
          <s>|</s>
          <span>{{ t('timeline.segmentPrefixUpper') }} #{{ activeRecording ? activeRecording.id : '-' }}</span>
          <s>|</s>
          <span>{{ formatSeconds(currentTimeSec) }} / {{ formatSeconds(videoDurationSec) }}</span>
        </div>

        <!-- Big Center Play Button Overlay -->
        <button
          v-if="!isPlaying && isPlayerReady && !videoError"
          class="big-play-btn"
          type="button"
          @click="togglePlay"
          :aria-label="t('timeline.play')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>
        </button>

        <!-- Video Error Overlay -->
        <div v-if="videoError" class="video-error-overlay">
          <svg viewBox="0 0 24 24" aria-hidden="true" style="width: 32px; height: 32px; color: var(--crit); margin-bottom: 8px; fill: none; stroke: currentColor; stroke-width: 2;">
            <path d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/>
          </svg>
          <p style="font-weight: 700; font-size: 14px; color: #f2f2ee;">{{ t('timeline.videoLoadFailed') }}</p>
          <p style="font-size: 12px; color: #a8a8a2; margin-top: 4px;">{{ videoError }}</p>
          <button class="btn o s" type="button" style="margin-top: 12px;" @click="retryPlayback">
            {{ t('timeline.retry') }}
          </button>
        </div>

        <!-- Interactive Bottom Scrub Bar (36px Touch Hit Area + Pointer Drag) -->
        <div
          class="player-scrub"
          role="slider"
          tabindex="0"
          :aria-label="t('timeline.seekTime')"
          :aria-valuemin="0"
          :aria-valuemax="Math.floor(videoDurationSec || 0)"
          :aria-valuenow="Math.floor(currentTimeSec || 0)"
          :aria-valuetext="formatElapsedValueText"
          @pointerdown="onScrubPointerDown"
          @pointermove="onScrubPointerMove"
          @pointerup="onScrubPointerUp"
          @pointercancel="onScrubPointerUp"
          @keydown.left.prevent="stepSeconds(-5)"
          @keydown.right.prevent="stepSeconds(5)"
          @keydown.down.prevent="stepSeconds(-10)"
          @keydown.up.prevent="stepSeconds(10)"
          @keydown.home.prevent="seekToTime(0)"
          @keydown.end.prevent="seekToTime(effectiveDurationSec)"
          @keydown.page-down.prevent="stepSeconds(-30)"
          @keydown.page-up.prevent="stepSeconds(30)"
        >
          <div class="scrub-rail">
            <div
              class="scrub-fill"
              :style="{ width: `${videoDurationSec > 0 ? (currentTimeSec / videoDurationSec) * 100 : 0}%` }"
            ></div>
          </div>
        </div>
      </div>

      <!-- Jog Shuttle Bardeck Controls -->
      <div class="bardeck-controls">
        <div class="grp-jog">
          <button
            class="btn o s"
            type="button"
            :title="`${t('timeline.prevSegment')} (Alt + ←)`"
            :aria-label="t('timeline.prevSegment')"
            :disabled="!isPlayerReady || !hasPreviousSegment"
            @click="playPreviousSegment"
            :style="{ opacity: !isPlayerReady || !hasPreviousSegment ? 0.35 : 1 }"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5v14M17 12 7 5v14z"/></svg>
          </button>
          <button class="btn o s" type="button" :disabled="!isPlayerReady" @click="stepSeconds(-5)">-5s</button>
          <button class="btn o s" type="button" :disabled="!isPlayerReady" @click="stepSeconds(-1)">-1s</button>

          <button class="btn p s" type="button" :disabled="!isPlayerReady" @click="togglePlay" style="padding: 0 16px;">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path :d="isPlaying ? 'M7 5h4v14H7zM13 5h4v14h-4z' : 'M8 5v14l11-7z'"/>
            </svg>
            <span>{{ isPlaying ? t('timeline.paused') : t('timeline.play') }}</span>
          </button>

          <button class="btn o s" type="button" :disabled="!isPlayerReady" @click="stepSeconds(1)">+1s</button>
          <button class="btn o s" type="button" :disabled="!isPlayerReady" @click="stepSeconds(5)">+5s</button>
          <button
            class="btn o s"
            type="button"
            :title="`${t('timeline.nextSegment')} (Alt + →)`"
            :aria-label="t('timeline.nextSegment')"
            :disabled="!isPlayerReady || !hasNextSegment"
            @click="playNextSegment"
            :style="{ opacity: !isPlayerReady || !hasNextSegment ? 0.35 : 1 }"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5v14M7 12l10-7v14z"/></svg>
          </button>
        </div>

        <!-- Playback Rate Pill Segment -->
        <div class="seg" role="group" :aria-label="t('timeline.playbackRate')">
          <button
            v-for="rate in [0.5, 1, 1.5, 2, 4]"
            :key="rate"
            type="button"
            :aria-pressed="playbackRate === rate"
            :disabled="!isPlayerReady"
            @click="setPlaybackRate(rate)"
          >
            {{ rate }}x
          </button>
        </div>

        <!-- Auto Advance Toggle -->
        <button
          class="btn o s"
          type="button"
          :class="{ active: autoAdvance }"
          :disabled="!isPlayerReady"
          @click="autoAdvance = !autoAdvance"
          :title="t('timeline.autoAdvanceTooltip')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
          <span>{{ t('timeline.autoAdvance') }}</span>
        </button>
      </div>
    </article>

    <!-- AI Activity Ribbon Card -->
    <article class="card rv" style="--i:3; margin-bottom: 16px;">
      <div class="ch">
        <span class="ico">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17l6-6 4 4 8-8M15 7h6v6"/></svg>
        </span>
        <div style="flex: 1;">
          <h2>{{ t('timeline.activityRibbon') }}</h2>
          <p class="mono">
            {{ t('timeline.activityWindows', { count: activityWindows.length }) }} · {{ t('timeline.weightedLegend') }}
          </p>
        </div>

        <div class="ribbon-legend">
          <span><i style="background: var(--crit);"></i>{{ t('timeline.levelHigh') }}</span>
          <span><i style="background: var(--warn);"></i>{{ t('timeline.levelMid') }}</span>
          <span><i style="background: var(--iris);"></i>{{ t('timeline.levelLow') }}</span>
        </div>
      </div>

      <!-- Timeline Band Track (Temporally Aligned Absolute Bars) -->
      <div
        class="band-track"
        ref="timelineTrackRef"
        :aria-label="t('timeline.activityRibbon')"
        @pointerdown="onScrubPointerDown"
        @pointermove="onScrubPointerMove"
        @pointerup="onScrubPointerUp"
        @pointercancel="onScrubPointerUp"
      >
        <div v-if="activityWindows.length === 0" class="empty-band">
          {{ activityWindowsSource === 'unavailable' ? t('timeline.activityIndexUnavailable') : t('timeline.noActivityData') }}
        </div>
        <template v-else>
          <i
            v-for="(w, idx) in activityWindows"
            :key="idx"
            class="band-bar"
            :style="getActivityBarStyle(w)"
            :title="t('timeline.windowTooltip', { sec: w.start_offset_sec, score: w.weighted_activity_score })"
          ></i>
        </template>

        <b
          class="playhead-line"
          :style="{ left: `${videoDurationSec > 0 ? (currentTimeSec / videoDurationSec) * 100 : 0}%` }"
        ></b>
      </div>

      <!-- Time Axis -->
      <div class="ax mono">
        <span>00:00</span>
        <span>{{ formatSeconds(effectiveDurationSec * 0.25) }}</span>
        <span>{{ formatSeconds(effectiveDurationSec * 0.5) }}</span>
        <span>{{ formatSeconds(effectiveDurationSec * 0.75) }}</span>
        <span>{{ formatSeconds(effectiveDurationSec) }}</span>
      </div>
    </article>

    <!-- Two-Column Section: AI Detections & Available Segments -->
    <section class="g c">
      <article class="card rv" style="--i:4;">
        <div class="ch">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1"/></svg>
          </span>
          <div style="flex: 1;">
            <h2>{{ t('timeline.eventsList') }}</h2>
            <p class="mono">{{ t('timeline.eventsCount', { filtered: filteredEvents.length, total: detectionEvents.length }) }}</p>
          </div>
        </div>

        <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px;">
          <div class="seg" role="group" :aria-label="t('timeline.eventCategories')">
            <button
              v-for="cat in ['semua', 'person', 'vehicle', 'pet']"
              :key="cat"
              type="button"
              :aria-pressed="selectedEventFilter === cat"
              @click="selectedEventFilter = cat"
            >
              {{ cat === 'semua' ? t('timeline.filterAll') : cat === 'person' ? t('toggle.person') : cat === 'vehicle' ? t('toggle.vehicles') : t('toggle.pets') }}
            </button>
          </div>

          <select class="sel mono" style="height: 34px; margin-left: auto;" v-model="minConfidence" :aria-label="t('timeline.allConfidence')">
            <option :value="0">{{ t('timeline.allConfidence') }}</option>
            <option :value="0.4">&ge; 40%</option>
            <option :value="0.6">&ge; 60%</option>
            <option :value="0.8">&ge; 80%</option>
          </select>
        </div>

        <p v-if="filteredEvents.length === 0" class="empty-state">
          {{ t('timeline.noEventsMatch') }}
        </p>

        <div v-else class="event-scroll-list">
          <button
            v-for="ev in filteredEvents"
            :key="ev.id"
            class="event-card-row"
            type="button"
            @click="seekToEvent(ev)"
          >
            <div style="display: flex; align-items: center; gap: 10px;">
              <span class="event-type-dot"></span>
              <span style="font-weight: 700; font-size: 13.5px; color: var(--tx);">{{ ev.class_name }}</span>
              <span class="pill iris mono" style="font-size: 11px;">
                {{ (ev.confidence * 100).toFixed(0) }}%
              </span>
            </div>
            <div class="mono" style="font-size: 12px; color: var(--mu);">
              {{ formatTime(ev.detected_at, true) }} (+{{ getEventOffsetSec(ev) }}s)
            </div>
          </button>
        </div>

        <div
          v-if="eventsTotal > detectionEvents.length"
          class="truncation-notice"
          data-testid="events-truncation-notice"
          role="status"
        >
          <span class="mono tabular-nums">
            {{ t('timeline.eventsTruncatedNotice', { count: detectionEvents.length, total: eventsTotal }) }}
          </span>
          <button
            type="button"
            class="btn o s pagination-btn"
            data-testid="events-load-more-btn"
            :disabled="isLoadingMoreEvents"
            @click="loadMoreEvents"
          >
            {{ isLoadingMoreEvents ? t('timeline.loadingMoreEvents') : t('timeline.loadMoreEvents') }}
          </button>
        </div>
      </article>

      <article class="card rv" style="--i:5;">
        <div class="ch">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
          </span>
          <div style="flex: 1;">
            <h2>{{ t('timeline.segmentsList') }}</h2>
            <p class="mono tabular-nums">{{ recordingsRangeText }}</p>
          </div>

          <select class="sel mono" style="height: 34px; font-size: 12px;" v-model="recordingStatusFilter" :aria-label="t('timeline.segmentsList')">
            <option value="ALL">{{ t('timeline.allStatus') }}</option>
            <option value="FINISHED">{{ t('timeline.statusFinished') }}</option>
            <option value="RECORDING">{{ t('timeline.statusRecording') }}</option>
          </select>
        </div>

        <div class="segment-filters">
          <label class="date-field">
            <span>{{ t('timeline.dateFromLabel') }}</span>
            <input
              v-model="recordingsFrom"
              type="date"
              class="sel mono date-input"
              data-testid="recordings-from-input"
              :aria-label="t('timeline.dateFromLabel')"
              :disabled="!hasCameras"
              @change="onDateFilterChange"
            />
          </label>
          <label class="date-field">
            <span>{{ t('timeline.dateToLabel') }}</span>
            <input
              v-model="recordingsTo"
              type="date"
              class="sel mono date-input"
              data-testid="recordings-to-input"
              :aria-label="t('timeline.dateToLabel')"
              :disabled="!hasCameras"
              @change="onDateFilterChange"
            />
          </label>
          <button
            v-if="recordingsFrom || recordingsTo"
            type="button"
            class="btn o s pagination-btn"
            @click="clearDateFilters"
          >
            {{ t('timeline.clearDateFilter') }}
          </button>
        </div>

        <div v-if="isRecordingsLoading" class="empty-state">
          {{ t('timeline.loadingRecordings') }}
        </div>
        <div v-else-if="recordingsError" class="empty-state error-state" style="text-align: center; padding: 16px;">
          <p style="margin-bottom: 8px; color: var(--crit);">{{ recordingsError }}</p>
          <button class="btn s o pagination-btn" type="button" @click="() => fetchRecordings()">
            {{ t('timeline.retry') }}
          </button>
        </div>
        <p v-else-if="filteredRecordings.length === 0" class="empty-state">
          {{ t('timeline.emptyNoRecordings') }}
        </p>
        <div v-else class="segment-scroll-list">
          <button
            v-for="rec in filteredRecordings"
            :key="rec.id"
            class="segment-card-row"
            :class="{ active: activeRecording?.id === rec.id }"
            type="button"
            @click="selectRecording(rec)"
          >
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
              <div style="display: flex; align-items: center; gap: 8px;">
                <i
                  class="segment-dot"
                  :class="{ live: rec.status === 'RECORDING', done: isRecordingPlayable(rec) }"
                ></i>
                <span style="font-weight: 700; font-size: 13.5px;">{{ t('timeline.segmentPrefix') }} #{{ rec.id }}</span>
              </div>
              <span class="pill mono" style="font-size: 11px;">
                {{ rec.status === 'RECORDING' ? t('timeline.statusRecordingText') : formatDuration(rec.duration_sec) }}
              </span>
            </div>

            <div style="font-size: 12px; color: var(--mu); margin: 4px 0;">
              {{ formatDateTime(rec.started_at) }}
            </div>

            <div class="mono" style="display: flex; justify-content: space-between; font-size: 11.5px; color: var(--mu);">
              <span>{{ t('timeline.rawPrefix') }}: <b>{{ formatBytes(rec.raw_size_bytes) }}</b></span>
              <span>
                {{ rec.compressed_size_bytes ? `${t('timeline.compPrefix')}: ${formatBytes(rec.compressed_size_bytes)}` : t('timeline.notCompressed') }}
              </span>
            </div>
          </button>
        </div>

        <div v-if="recordingsTotal > recordingsPageSize || recordingsPage > 1" class="pagination-bar">
          <button
            type="button"
            class="btn o s pagination-btn"
            data-testid="segments-prev-btn"
            :disabled="recordingsPage <= 1 || isRecordingsLoading"
            @click="goToRecordingsPage(recordingsPage - 1)"
          >
            {{ t('timeline.prevPage') }}
          </button>
          <span class="mono tabular-nums page-indicator">
            {{ t('timeline.pageIndicator', { page: recordingsPage, totalPages: totalRecordingsPages }) }}
          </span>
          <button
            type="button"
            class="btn o s pagination-btn"
            data-testid="segments-next-btn"
            :disabled="recordingsPage >= totalRecordingsPages || isRecordingsLoading"
            @click="goToRecordingsPage(recordingsPage + 1)"
          >
            {{ t('timeline.nextPage') }}
          </button>
        </div>
      </article>
    </section>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick } from "vue";
import { useCamerasStore } from "../stores/cameras.js";
import { useAuthStore } from "../stores/auth.js";
import { useConfigStore } from "../stores/config.js";
import { useI18n } from "../i18n/index.js";
import { apiClient } from "../services/apiClient.js";

const apiFetch = (input: RequestInfo | URL, init?: RequestInit) => apiClient.rawFetch(input, init);
import {
  isRecordingPlayable,
  findNextPlayableIndex,
  findOlderPlayableIndex,
} from "../services/playback.js";
import { useMediaTicket } from "../modules/media/useMediaTicket.js";
import { useDateTimeFormat } from "../modules/datetime/useDateTimeFormat.js";
import { useSystemConfig } from "../modules/config/useSystemConfig.js";

const { t } = useI18n();
const { liveServerClock, formatDateTime, formatTime } = useDateTimeFormat();
const { uiPublic } = useSystemConfig();
const { acquirePlaybackStream, acquireDownloadUrl, cancelPendingPlayback } = useMediaTicket();

const camerasStore = useCamerasStore();
const authStore = useAuthStore();
const configStore = useConfigStore();

const playbackVideoRef = ref<HTMLVideoElement | null>(null);
const playerContainerRef = ref<HTMLElement | null>(null);
const timelineTrackRef = ref<HTMLElement | null>(null);

const selectedCamId = ref<number>(0);
const streamMode = ref<"raw" | "compressed">("raw");
const recordings = ref<any[]>([]);
const activeRecording = ref<any | null>(null);
const activityWindows = ref<any[]>([]);
const activityWindowsSource = ref<string>("indexed");
const detectionEvents = ref<any[]>([]);
const videoPlaybackUrl = ref<string>("");
const isTicketLoading = ref<boolean>(false);

const isPlaying = ref<boolean>(false);
const playbackRate = ref<number>(1);
const autoAdvance = ref<boolean>(true);
const currentTimeSec = ref<number>(0);
const videoDurationSec = ref<number>(0);
const videoError = ref<string | null>(null);
const pendingAutoplay = ref<boolean>(false);

const selectedEventFilter = ref<string>("semua");
const minConfidence = ref<number>(0);
const recordingStatusFilter = ref<string>("ALL");

let isScrubbing = false;

const isRecordingCompressed = (rec: any): boolean => {
  if (!rec) return false;
  return Boolean(rec.has_compressed) || (rec.status === "COMPLETED" && (rec.compressed_size_bytes || 0) > 0);
};

const isRecordingRawAvailable = (rec: any): boolean => {
  if (!rec) return false;
  if (typeof rec.has_raw === "boolean") return rec.has_raw;
  return !rec.raw_deleted_at && (rec.raw_size_bytes || 0) > 0;
};

const getRecordingAgeHours = (rec: any): number => {
  if (!rec?.started_at) return 0;
  const started = new Date(rec.started_at).getTime();
  if (isNaN(started)) return 0;
  return Math.max(0, (Date.now() - started) / (1000 * 3600));
};

const isCurrentRecordingCompressed = computed(() => isRecordingCompressed(activeRecording.value));
const isCurrentRecordingRawAvailable = computed(() => isRecordingRawAvailable(activeRecording.value));

const snapshotExtLabel = computed(() => {
  const fmt = uiPublic.value.snapshotFormat || "jpeg";
  return fmt === "png" ? "PNG" : fmt === "webp" ? "WEBP" : "JPG";
});

const vmafGatePass = computed(() => {
  const gate = activeRecording.value?.quality_gate_met;
  return gate === 1 || gate === true;
});

const vmafScoreText = computed(() => {
  const val = activeRecording.value?.vmaf_mean;
  return val != null && !isNaN(Number(val)) ? Number(val).toFixed(1) : "—";
});

const vmafIndicatorColor = computed(() => {
  if (activeRecording.value?.vmaf_mean == null || isNaN(Number(activeRecording.value.vmaf_mean))) {
    return "var(--mu)";
  }
  return vmafGatePass.value ? "var(--good)" : "var(--warn)";
});

const selectedCamera = computed(() =>
  camerasStore.cameras.find((cam) => cam.id === selectedCamId.value)
);

const hasCameras = computed(() => camerasStore.cameras.length > 0);
const hasRecordings = computed(() => recordings.value.length > 0);

const currentCameraName = computed(() => {
  if (selectedCamera.value) return selectedCamera.value.name;
  if (!hasCameras.value) return t("timeline.noCameras");
  return selectedCamId.value ? `${t("timeline.camera")} ${selectedCamId.value}` : t("timeline.noCameras");
});

const timelineVideoStyle = computed(() => {
  const cam = selectedCamera.value;
  if (!cam || !cam.split_count || cam.split_count <= 1) {
    return {
      width: "100%",
      height: "100%",
      objectFit: "contain" as const,
    };
  }
  const count = cam.split_count;
  const idx = cam.slice_index || 0;
  return {
    position: "absolute" as const,
    width: "100%",
    height: `${count * 100}%`,
    top: `-${idx * 100}%`,
    left: "0",
    objectFit: "fill" as const,
  };
});

const isPlayerReady = computed(() => Boolean(videoPlaybackUrl.value));

const effectiveDurationSec = computed(() =>
  Math.max(20, Number(videoDurationSec.value || activeRecording.value?.duration_sec || 60))
);

const currentFileSizeBytes = computed(() => {
  if (!activeRecording.value) return 0;
  if (streamMode.value === "compressed" && activeRecording.value.compressed_size_bytes) {
    return activeRecording.value.compressed_size_bytes;
  }
  return activeRecording.value.raw_size_bytes || 0;
});

const rawRatioPct = computed(() => {
  const raw = Number(activeRecording.value?.raw_size_bytes || 0);
  const comp = isCurrentRecordingCompressed.value
    ? Number(activeRecording.value?.compressed_size_bytes || 0)
    : 0;
  if (raw <= 0 && comp <= 0) return 0;
  const maxBytes = Math.max(raw, comp, 1);
  return Number(((raw / maxBytes) * 100).toFixed(1));
});

const compRatioPct = computed(() => {
  if (!isCurrentRecordingCompressed.value) return 0;
  const raw = Number(activeRecording.value?.raw_size_bytes || 0);
  const comp = Number(activeRecording.value?.compressed_size_bytes || 0);
  if (comp <= 0) return 0;
  const maxBytes = Math.max(raw, comp, 1);
  return Number(((comp / maxBytes) * 100).toFixed(1));
});

const compressionRatioStr = computed(() => {
  if (!isCurrentRecordingCompressed.value) {
    return t("timeline.notCompressedRaw");
  }
  if (!activeRecording.value?.raw_size_bytes || !activeRecording.value?.compressed_size_bytes) {
    return "1 : 1.0";
  }
  const ratio = activeRecording.value.raw_size_bytes / activeRecording.value.compressed_size_bytes;
  return `${ratio.toFixed(1)}x ${t("timeline.compact")}`;
});

const filteredRecordings = computed(() => {
  if (recordingStatusFilter.value === "FINISHED") {
    return recordings.value.filter((r) => isRecordingPlayable(r));
  }
  if (recordingStatusFilter.value === "RECORDING") {
    return recordings.value.filter((r) => r.status === "RECORDING");
  }
  return recordings.value;
});

const activeRecordingIndex = computed(() => {
  if (!activeRecording.value) return -1;
  return recordings.value.findIndex((r) => r.id === activeRecording.value.id);
});

const hasPreviousSegment = computed(() => {
  if (activeRecordingIndex.value < 0) return false;
  return findOlderPlayableIndex(recordings.value, activeRecordingIndex.value) >= 0;
});

const hasNextSegment = computed(() => {
  if (activeRecordingIndex.value <= 0) return false;
  return findNextPlayableIndex(recordings.value, activeRecordingIndex.value) >= 0;
});

const playPreviousSegment = () => {
  const olderIndex = findOlderPlayableIndex(recordings.value, activeRecordingIndex.value);
  if (olderIndex >= 0) {
    void selectRecording(recordings.value[olderIndex]);
  }
};

const playNextSegment = () => {
  const nextIndex = findNextPlayableIndex(recordings.value, activeRecordingIndex.value);
  if (nextIndex >= 0) {
    void selectRecording(recordings.value[nextIndex]);
  }
};

const filteredEvents = computed(() => {
  return detectionEvents.value.filter((ev) => {
    if (minConfidence.value > 0 && ev.confidence < minConfidence.value) {
      return false;
    }
    if (selectedEventFilter.value === "semua") return true;
    const c = (ev.class_name || "").toLowerCase();
    if (selectedEventFilter.value === "person") return c === "person";
    if (selectedEventFilter.value === "vehicle") {
      return ["car", "truck", "bus", "motorcycle", "bicycle"].includes(c);
    }
    if (selectedEventFilter.value === "pet") return ["cat", "dog", "bird"].includes(c);
    return true;
  });
});

const getEventOffsetSec = (ev: any): number => {
  if (!activeRecording.value || !ev.detected_at) return 0;
  const startMs = new Date(activeRecording.value.started_at).getTime();
  const eventMs = new Date(ev.detected_at).getTime();
  return Math.max(0, Math.floor((eventMs - startMs) / 1000));
};

const getActivityBarColor = (score: number): string => {
  if (score >= 30) return "var(--crit)";
  if (score >= 10) return "var(--warn)";
  return "var(--iris)";
};

const getActivityBarStyle = (w: any) => {
  const dur = effectiveDurationSec.value;
  const startSec = Math.max(0, Number(w.start_offset_sec || 0));
  const leftPct = Math.min(99.2, (startSec / dur) * 100);
  const widthPct = Math.max(0.6, Math.min(100 - leftPct, (20 / dur) * 100));
  const score = Number(w.weighted_activity_score || 0);
  return {
    left: `${leftPct.toFixed(2)}%`,
    width: `calc(${widthPct.toFixed(2)}% - 1px)`,
    height: `${Math.min(100, Math.max(14, score * 3.4))}%`,
    background: getActivityBarColor(score),
    opacity: score > 0 ? 0.95 : 0.35,
  };
};

const formatSeconds = (sec: number): string => {
  if (isNaN(sec) || sec < 0) return "00:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

const formatDuration = (sec: number | null | undefined): string => {
  if (sec == null || isNaN(sec)) return t("timeline.statusRecordingText");
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
};

const formatBytes = (bytes: number | null | undefined): string => {
  if (bytes == null || isNaN(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
};

const togglePlay = () => {
  if (!playbackVideoRef.value) return;
  if (playbackVideoRef.value.paused) {
    playbackVideoRef.value.play().catch(() => {});
  } else {
    playbackVideoRef.value.pause();
  }
};

const stepSeconds = (delta: number) => {
  if (!playbackVideoRef.value) return;
  const newTime = Math.max(
    0,
    Math.min(effectiveDurationSec.value, playbackVideoRef.value.currentTime + delta)
  );
  playbackVideoRef.value.currentTime = newTime;
};

const seekToTime = (targetTime: number) => {
  const clamped = Math.max(0, Math.min(effectiveDurationSec.value, targetTime));
  if (playbackVideoRef.value) {
    playbackVideoRef.value.currentTime = clamped;
  }
  currentTimeSec.value = clamped;
};

const formatElapsedValueText = computed(() => {
  return `${formatSeconds(currentTimeSec.value)} / ${formatSeconds(effectiveDurationSec.value)}`;
});

const setPlaybackRate = (rate: number) => {
  playbackRate.value = rate;
  if (playbackVideoRef.value) {
    playbackVideoRef.value.playbackRate = rate;
  }
};

const toggleFullscreen = () => {
  if (!playerContainerRef.value) return;
  if (!document.fullscreenElement) {
    playerContainerRef.value.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
};

const seekFromPointer = (target: HTMLElement, clientX: number) => {
  if (!playbackVideoRef.value) return;
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0) return;
  const percent = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const targetTime = percent * effectiveDurationSec.value;
  playbackVideoRef.value.currentTime = targetTime;
  currentTimeSec.value = targetTime;
};

const onScrubPointerDown = (e: PointerEvent) => {
  const target = e.currentTarget as HTMLElement | null;
  if (!target || !playbackVideoRef.value) return;
  isScrubbing = true;
  try {
    target.setPointerCapture(e.pointerId);
  } catch {}
  seekFromPointer(target, e.clientX);
};

const onScrubPointerMove = (e: PointerEvent) => {
  if (!isScrubbing) return;
  const target = e.currentTarget as HTMLElement | null;
  if (!target) return;
  seekFromPointer(target, e.clientX);
};

const onScrubPointerUp = (e: PointerEvent) => {
  if (!isScrubbing) return;
  isScrubbing = false;
  const target = e.currentTarget as HTMLElement | null;
  if (target) {
    try {
      target.releasePointerCapture(e.pointerId);
    } catch {}
  }
};

const captureSnapshot = () => {
  const video = playbackVideoRef.value;
  if (!video) return;

  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;
  const splitCount = Math.max(1, Number(selectedCamera.value?.split_count || 1));
  const sliceIndex = Math.max(0, Math.min(splitCount - 1, Number(selectedCamera.value?.slice_index || 0)));

  const sx = 0;
  const sy = splitCount > 1 ? Math.round((vh * sliceIndex) / splitCount) : 0;
  const sw = vw;
  const sh = splitCount > 1 ? Math.round(vh / splitCount) : vh;

  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

  if (uiPublic.value.snapshotOverlay) {
    const stamp = `${currentCameraName.value} · ${formatDateTime(new Date())}`;
    const fontSize = Math.max(14, Math.round(canvas.height * 0.026));
    ctx.font = `600 ${fontSize}px ui-monospace, monospace`;
    const metrics = ctx.measureText(stamp);
    const padX = 12;
    const padY = 8;
    const boxW = metrics.width + padX * 2;
    const boxH = fontSize + padY * 2;
    ctx.fillStyle = "rgba(17, 17, 17, 0.78)";
    ctx.fillRect(16, canvas.height - boxH - 16, boxW, boxH);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(stamp, 16 + padX, canvas.height - 16 - padY - 2);
  }

  const fmt = uiPublic.value.snapshotFormat || "jpeg";
  const mime = fmt === "png" ? "image/png" : fmt === "webp" ? "image/webp" : "image/jpeg";
  const ext = fmt === "png" ? "png" : fmt === "webp" ? "webp" : "jpg";
  const quality = Math.max(0.1, Math.min(1, Number(uiPublic.value.snapshotQuality ?? 92) / 100));
  const camName = currentCameraName.value.replace(/[^a-zA-Z0-9_-]+/g, "_");
  const filename = `Quantis_${camName}_${Date.now()}.${ext}`;

  canvas.toBlob(
    (blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.download = filename;
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    mime,
    mime === "image/png" ? undefined : quality
  );
};

const downloadVideo = async () => {
  if (!activeRecording.value) return;
  const rec = activeRecording.value;
  try {
    const downloadUrl = await acquireDownloadUrl(rec.id, streamMode.value);
    const link = document.createElement("a");
    link.href = downloadUrl;
    link.download = `Cam${rec.camera_id}_${String(rec.id)}.mp4`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (err: any) {
    videoError.value = err?.message || t("timeline.downloadFailed");
  }
};

const loadPlaybackUrlForActive = async (
  recId: number,
  mode: "raw" | "compressed",
  signal?: AbortSignal
): Promise<boolean> => {
  isTicketLoading.value = true;
  try {
    const result = await acquirePlaybackStream(recId, mode, signal);
    if (!result) return false;
    if (activeRecording.value?.id !== recId) return false;
    videoPlaybackUrl.value = result.streamUrl;
    return true;
  } catch (err: any) {
    if (activeRecording.value?.id === recId) {
      videoPlaybackUrl.value = "";
      videoError.value = err?.message || t("timeline.videoLoadFailed");
    }
    return false;
  } finally {
    if (activeRecording.value?.id === recId) {
      isTicketLoading.value = false;
    }
  }
};

const setStreamMode = async (mode: "raw" | "compressed") => {
  if (mode === "compressed" && !isCurrentRecordingCompressed.value) return;
  if (mode === "raw" && !isCurrentRecordingRawAvailable.value) return;
  if (streamMode.value === mode || !activeRecording.value) return;

  const prevTime = playbackVideoRef.value?.currentTime ?? 0;
  const wasPlaying = playbackVideoRef.value ? !playbackVideoRef.value.paused : false;
  const recId = activeRecording.value.id;

  streamMode.value = mode;
  videoError.value = null;

  const ok = await loadPlaybackUrlForActive(recId, mode);
  if (!ok) return;
  await nextTick();

  const videoEl = playbackVideoRef.value;
  if (videoEl) {
    videoEl.addEventListener(
      "loadedmetadata",
      () => {
        videoEl.currentTime = prevTime;
        videoEl.playbackRate = playbackRate.value;
        if (wasPlaying) {
          videoEl.play().catch(() => {});
        }
      },
      { once: true }
    );
  }
};

const onTimeUpdate = () => {
  if (playbackVideoRef.value && !isScrubbing) {
    currentTimeSec.value = playbackVideoRef.value.currentTime;
  }
};

const onLoadedMetadata = () => {
  if (playbackVideoRef.value) {
    videoDurationSec.value =
      playbackVideoRef.value.duration || activeRecording.value?.duration_sec || 60;
    playbackVideoRef.value.playbackRate = playbackRate.value;
    videoError.value = null;
    if (pendingAutoplay.value) {
      pendingAutoplay.value = false;
      playbackVideoRef.value.play().catch(() => {});
    }
  }
};

const onVideoEnded = () => {
  isPlaying.value = false;
  if (!autoAdvance.value) return;
  const nextIndex = findNextPlayableIndex(recordings.value, activeRecordingIndex.value);
  if (nextIndex < 0) return;
  pendingAutoplay.value = true;
  void selectRecording(recordings.value[nextIndex]);
};

const onVideoError = (e: Event) => {
  const video = e.target as HTMLVideoElement;
  if (!video.currentSrc) return;
  videoError.value = t("timeline.videoLoadFailed");
};

const retryPlayback = async () => {
  if (!activeRecording.value) return;
  videoError.value = null;
  const prevTime = currentTimeSec.value || playbackVideoRef.value?.currentTime || 0;
  const wasPlaying = playbackVideoRef.value ? !playbackVideoRef.value.paused : false;

  const ok = await loadPlaybackUrlForActive(activeRecording.value.id, streamMode.value);
  if (!ok) return;

  await nextTick();
  const videoEl = playbackVideoRef.value;
  if (!videoEl) return;
  videoEl.addEventListener(
    "loadedmetadata",
    () => {
      videoEl.currentTime = prevTime;
      videoEl.playbackRate = playbackRate.value;
      if (wasPlaying) videoEl.play().catch(() => {});
    },
    { once: true }
  );
  videoEl.load();
};

let recordingsAbortController: AbortController | null = null;
let recordingDetailAbortController: AbortController | null = null;
let recordingsFetchSeq = 0;
let selectRecordingSeq = 0;

const isRecordingsLoading = ref(false);
const recordingsError = ref<string | null>(null);
const recordingsTotal = ref<number>(0);
const recordingsPage = ref<number>(1);
const recordingsPageSize = ref<number>(100);
const recordingsFrom = ref<string>("");
const recordingsTo = ref<string>("");
const eventsTotal = ref<number>(0);
const eventsPage = ref<number>(1);
const isLoadingMoreEvents = ref<boolean>(false);

const totalRecordingsPages = computed(() =>
  Math.max(1, Math.ceil(recordingsTotal.value / Math.max(1, recordingsPageSize.value)))
);

const recordingsStartIndex = computed(() => {
  if (recordings.value.length === 0 || recordingsTotal.value === 0) return 0;
  return (recordingsPage.value - 1) * recordingsPageSize.value + 1;
});

const recordingsEndIndex = computed(() => {
  if (recordings.value.length === 0 || recordingsTotal.value === 0) return 0;
  return Math.min(recordingsTotal.value, recordingsStartIndex.value + recordings.value.length - 1);
});

const recordingsRangeText = computed(() => {
  if (recordingsTotal.value > 0 && recordings.value.length > 0) {
    return t("timeline.segmentsRange", {
      start: recordingsStartIndex.value,
      end: recordingsEndIndex.value,
      total: recordingsTotal.value,
    });
  }
  return t("timeline.segmentsAvailable", { count: filteredRecordings.value.length });
});

function toIsoBoundary(dateStr: string, endOfDay: boolean): string | null {
  const trimmed = dateStr.trim();
  if (!trimmed) return null;
  const suffix = endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z";
  const parsed = new Date(`${trimmed}${suffix}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

const fetchRecordings = async (targetPage?: number) => {
  if (recordingsAbortController) {
    recordingsAbortController.abort();
  }
  const abortCtrl = new AbortController();
  recordingsAbortController = abortCtrl;
  const currentSeq = ++recordingsFetchSeq;
  const camId = selectedCamId.value;
  const pageToFetch =
    typeof targetPage === "number" && Number.isInteger(targetPage) && targetPage >= 1
      ? targetPage
      : recordingsPage.value;

  if (!camId) {
    cancelPendingPlayback();
    if (recordingDetailAbortController) {
      recordingDetailAbortController.abort();
      recordingDetailAbortController = null;
    }
    videoPlaybackUrl.value = "";
    recordings.value = [];
    recordingsTotal.value = 0;
    recordingsPage.value = 1;
    activeRecording.value = null;
    activityWindows.value = [];
    detectionEvents.value = [];
    eventsTotal.value = 0;
    eventsPage.value = 1;
    isRecordingsLoading.value = false;
    recordingsError.value = null;
    return;
  }

  isRecordingsLoading.value = true;
  recordingsError.value = null;

  try {
    const params = new URLSearchParams({
      camera_id: String(camId),
      page: String(pageToFetch),
      limit: String(recordingsPageSize.value),
    });
    const fromIso = toIsoBoundary(recordingsFrom.value, false);
    const toIso = toIsoBoundary(recordingsTo.value, true);
    if (fromIso) params.set("from", fromIso);
    if (toIso) params.set("to", toIso);

    const res = await apiFetch(`/api/recordings?${params.toString()}`, {
      signal: abortCtrl.signal,
    });
    if (currentSeq !== recordingsFetchSeq || selectedCamId.value !== camId) return;

    if (res.ok) {
      const data = await res.json();
      if (currentSeq !== recordingsFetchSeq || selectedCamId.value !== camId) return;
      recordings.value = data.recordings || [];
      recordingsTotal.value = Number(data.total ?? recordings.value.length);
      recordingsPage.value = Number(data.page ?? pageToFetch);
      if (data.limit) recordingsPageSize.value = Number(data.limit);

      if (recordings.value.length > 0) {
        if (!activeRecording.value || activeRecording.value.camera_id !== camId) {
          const healthySegment =
            recordings.value.find(
              (r: any) =>
                isRecordingPlayable(r) &&
                ((r.raw_size_bytes || 0) > 200000 || (r.compressed_size_bytes || 0) > 200000)
            ) || recordings.value.find((r: any) => isRecordingPlayable(r));

          if (healthySegment) {
            await selectRecording(healthySegment);
          } else {
            videoError.value = t("timeline.noPlayableSegments");
          }
        }
      } else {
        activeRecording.value = null;
        videoPlaybackUrl.value = "";
        activityWindows.value = [];
        detectionEvents.value = [];
        eventsTotal.value = 0;
        eventsPage.value = 1;
      }
    } else {
      recordingsError.value = t("timeline.fetchRecordingsFailed");
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || currentSeq !== recordingsFetchSeq) return;
    recordingsError.value = t("timeline.fetchRecordingsFailed");
  } finally {
    if (currentSeq === recordingsFetchSeq) {
      isRecordingsLoading.value = false;
    }
  }
};

const goToRecordingsPage = (page: number) => {
  const clamped = Math.max(1, Math.min(totalRecordingsPages.value, page));
  recordingsPage.value = clamped;
  void fetchRecordings(clamped);
};

const onDateFilterChange = () => {
  recordingsPage.value = 1;
  void fetchRecordings(1);
};

const clearDateFilters = () => {
  recordingsFrom.value = "";
  recordingsTo.value = "";
  recordingsPage.value = 1;
  void fetchRecordings(1);
};

const selectRecording = async (rec: any) => {
  if (recordingDetailAbortController) {
    recordingDetailAbortController.abort();
  }
  const detailAbortCtrl = new AbortController();
  recordingDetailAbortController = detailAbortCtrl;
  const currentSelectSeq = ++selectRecordingSeq;

  cancelPendingPlayback();
  videoPlaybackUrl.value = "";
  activeRecording.value = rec;
  videoError.value = null;
  currentTimeSec.value = 0;
  videoDurationSec.value = rec.duration_sec || 60;
  detectionEvents.value = [];
  eventsTotal.value = 0;
  eventsPage.value = 1;
  isLoadingMoreEvents.value = false;

  if (!isRecordingPlayable(rec)) {
    videoError.value =
      rec?.status === "RECORDING"
        ? t("timeline.segmentStillRecording")
        : t("timeline.segmentUnavailable");
    streamMode.value = "raw";
    return;
  }

  const delayHours = configStore.config?.compression?.compressionDelayHours ?? 24;
  const ageHours = getRecordingAgeHours(rec);
  const isCompressed = isRecordingCompressed(rec);
  const hasRaw = isRecordingRawAvailable(rec);

  let desiredMode: "raw" | "compressed" = "raw";
  if (!hasRaw && isCompressed) {
    desiredMode = "compressed";
  } else if (ageHours < delayHours || !isCompressed) {
    desiredMode = "raw";
  } else {
    desiredMode = "compressed";
  }
  streamMode.value = desiredMode;

  const playbackOk = await loadPlaybackUrlForActive(rec.id, desiredMode, detailAbortCtrl.signal);
  if (!playbackOk || currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;

  try {
    const res = await apiFetch(`/api/recordings/${rec.id}/activity-windows`, {
      signal: detailAbortCtrl.signal,
    });
    if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;

    if (res.ok) {
      const data = await res.json();
      if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;
      activityWindows.value = data.windows || [];
      activityWindowsSource.value =
        data.windows_source || (activityWindows.value.length > 0 ? "indexed" : "unavailable");
    } else {
      activityWindows.value = [];
      activityWindowsSource.value = "unavailable";
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || currentSelectSeq !== selectRecordingSeq) return;
    if (activeRecording.value?.id === rec.id) {
      activityWindows.value = [];
      activityWindowsSource.value = "unavailable";
    }
  }

  try {
    const fromTime = encodeURIComponent(rec.started_at);
    const toTime = encodeURIComponent(rec.ended_at || new Date().toISOString());
    const resEvents = await apiFetch(
      `/api/events?camera_id=${rec.camera_id}&from=${fromTime}&to=${toTime}&limit=100&page=1`,
      { signal: detailAbortCtrl.signal }
    );
    if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;

    if (resEvents.ok) {
      const data = await resEvents.json();
      if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;
      detectionEvents.value = data.events || [];
      eventsTotal.value = Number(data.total ?? detectionEvents.value.length);
      eventsPage.value = Number(data.page ?? 1);
    } else {
      detectionEvents.value = [];
      eventsTotal.value = 0;
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || currentSelectSeq !== selectRecordingSeq) return;
    if (activeRecording.value?.id === rec.id) {
      detectionEvents.value = [];
      eventsTotal.value = 0;
    }
  }
};

const loadMoreEvents = async () => {
  const rec = activeRecording.value;
  if (!rec || isLoadingMoreEvents.value) return;
  const currentSelectSeq = selectRecordingSeq;
  const nextPage = eventsPage.value + 1;
  const signal = recordingDetailAbortController?.signal;
  isLoadingMoreEvents.value = true;
  try {
    const fromTime = encodeURIComponent(rec.started_at);
    const toTime = encodeURIComponent(rec.ended_at || new Date().toISOString());
    const resEvents = await apiFetch(
      `/api/events?camera_id=${rec.camera_id}&from=${fromTime}&to=${toTime}&limit=100&page=${nextPage}`,
      { signal }
    );
    if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;
    if (resEvents.ok) {
      const data = await resEvents.json();
      if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;
      const incoming: any[] = data.events || [];
      const seen = new Set(detectionEvents.value.map((e) => e.id));
      for (const ev of incoming) {
        if (!seen.has(ev.id)) {
          detectionEvents.value.push(ev);
          seen.add(ev.id);
        }
      }
      eventsTotal.value = Number(data.total ?? eventsTotal.value);
      eventsPage.value = Number(data.page ?? nextPage);
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || currentSelectSeq !== selectRecordingSeq) return;
  } finally {
    if (currentSelectSeq === selectRecordingSeq) {
      isLoadingMoreEvents.value = false;
    }
  }
};

const seekToEvent = (ev: any) => {
  const offset = getEventOffsetSec(ev);
  if (playbackVideoRef.value) {
    playbackVideoRef.value.currentTime = offset;
    playbackVideoRef.value.play().catch(() => {});
  }
};

const onCameraChange = () => {
  cancelPendingPlayback();
  if (recordingDetailAbortController) {
    recordingDetailAbortController.abort();
    recordingDetailAbortController = null;
  }
  videoPlaybackUrl.value = "";
  activeRecording.value = null;
  videoError.value = null;
  recordingsPage.value = 1;
  recordingsTotal.value = 0;
  detectionEvents.value = [];
  eventsTotal.value = 0;
  eventsPage.value = 1;
  void fetchRecordings(1);
};

const onGlobalKeydown = (e: KeyboardEvent) => {
  const el = e.target as HTMLElement | null;
  const isEditable = Boolean(
    el &&
      (el.tagName === "INPUT" ||
        el.tagName === "SELECT" ||
        el.tagName === "TEXTAREA" ||
        el.isContentEditable ||
        el.closest("input, select, textarea, [contenteditable='true']"))
  );
  const hasOpenDialog = Boolean(document.querySelector("dialog[open], [role='dialog']"));
  if (isEditable || hasOpenDialog) {
    return;
  }
  if ((e.key === "f" || e.key === "F") && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    toggleFullscreen();
  } else if (e.altKey && e.key === "ArrowLeft") {
    e.preventDefault();
    if (hasPreviousSegment.value) playPreviousSegment();
  } else if (e.altKey && e.key === "ArrowRight") {
    e.preventDefault();
    if (hasNextSegment.value) playNextSegment();
  }
};

onMounted(() => {
  window.addEventListener("keydown", onGlobalKeydown);
  if (authStore.isAdmin) {
    configStore.fetchConfig().catch(() => {});
  }
  camerasStore.fetchCameras().then(() => {
    if (camerasStore.cameras.length > 0) {
      selectedCamId.value = camerasStore.cameras[0]!.id;
      void fetchRecordings();
    } else {
      selectedCamId.value = 0;
      recordings.value = [];
      activeRecording.value = null;
    }
  });
});

onUnmounted(() => {
  cancelPendingPlayback();
  if (recordingsAbortController) {
    recordingsAbortController.abort();
    recordingsAbortController = null;
  }
  if (recordingDetailAbortController) {
    recordingDetailAbortController.abort();
    recordingDetailAbortController = null;
  }
  window.removeEventListener("keydown", onGlobalKeydown);
});
</script>

<style scoped>
.timeline-view {
  min-width: 0;
  width: 100%;
  padding: 24px clamp(16px, 2vw, 32px) 48px;
}

.cam-bar {
  margin-bottom: 16px;
  padding: 12px 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}

.cam-bar-info {
  display: flex;
  align-items: center;
  gap: 12px;
}

.cam-title {
  display: block;
  font-size: 15px;
  font-weight: 700;
  color: var(--tx);
}

.cam-bar-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.sel {
  height: 40px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--glass2);
  color: var(--tx);
  font-weight: 600;
  font-size: var(--fs-sm);
  outline: none;
  cursor: pointer;
}

.sel:focus-visible {
  border-color: var(--iris);
}

.acts {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin: 16px 0;
}

.ratio-bars {
  display: grid;
  gap: 8px;
}

.ratio-row {
  display: grid;
  grid-template-columns: 56px 1fr;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--mu);
}

.player-wrapper {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  background: #000;
  border-radius: 18px;
  overflow: hidden;
  border: 1px solid var(--line);
}

.video-el {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  cursor: pointer;
}

.video-empty-state {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #a8a8a2;
  font-size: 13px;
  text-align: center;
  padding: 24px;
}

.player-chip {
  position: absolute;
  top: 14px;
  left: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-radius: 999px;
  background: #141413;
  color: #f7f7f5;
  font-size: 11px;
  pointer-events: none;
  border: 1px solid rgba(255, 255, 255, 0.16);
}

.player-beacon {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #a8a8a2;
}

.player-chip.on .player-beacon {
  background: #4cc380;
}

.big-play-btn {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 68px;
  height: 68px;
  border-radius: 50%;
  background: #f7f7f5;
  color: #111111;
  display: grid;
  place-items: center;
  border: 1px solid rgba(0, 0, 0, 0.15);
  cursor: pointer;
}

.big-play-btn svg {
  width: 30px;
  height: 30px;
  margin-left: 3px;
}

.video-error-overlay {
  position: absolute;
  inset: 0;
  background: #121211;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 24px;
  text-align: center;
}

.player-scrub {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  min-height: 36px;
  display: flex;
  align-items: flex-end;
  cursor: pointer;
  touch-action: none;
}

.scrub-rail {
  width: 100%;
  height: 8px;
  background: rgba(255, 255, 255, 0.24);
  transition: height 0.15s ease;
}

.player-scrub:hover .scrub-rail {
  height: 11px;
}

.scrub-fill {
  height: 100%;
  background: #6aa6ee;
  border-radius: 0 4px 4px 0;
}

.bardeck-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 12px;
  margin-top: 12px;
  border-top: 1px solid var(--line);
}

.grp-jog {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ribbon-legend {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--mu);
}

.ribbon-legend span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.ribbon-legend i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
}

.band-track {
  position: relative;
  height: 68px;
  background: var(--well);
  border-radius: 12px;
  overflow: hidden;
  display: flex;
  align-items: center;
  cursor: pointer;
  touch-action: none;
  border: 1px solid var(--line);
  margin-top: 6px;
}

.band-bar {
  position: absolute;
  bottom: 0;
  border-radius: 2px 2px 0 0;
  pointer-events: none;
}

.empty-band {
  width: 100%;
  text-align: center;
  color: var(--mu);
  font-size: 12px;
  padding: 0 12px;
}

.playhead-line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: var(--tx);
  pointer-events: none;
  z-index: 5;
}

.ax {
  display: flex;
  justify-content: space-between;
  color: var(--fa);
  font-size: 12px;
  margin-top: 8px;
}

.event-scroll-list,
.segment-scroll-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 280px;
  overflow-y: auto;
  scrollbar-width: thin;
  padding-right: 4px;
}

.event-card-row,
.segment-card-row {
  display: flex;
  flex-direction: column;
  padding: 10px 14px;
  border-radius: 12px;
  background: var(--glass2);
  border: 1px solid var(--line);
  text-align: left;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
  width: 100%;
}

.event-card-row {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}

.event-card-row:hover,
.segment-card-row:hover {
  background: var(--well);
  border-color: var(--iris);
}

.segment-card-row.active {
  background: var(--raised);
  border-color: var(--iris);
}

.event-type-dot,
.segment-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--mu);
}

.event-type-dot {
  background: var(--iris);
}

.segment-dot.live {
  background: var(--warn);
}

.segment-dot.done {
  background: var(--good);
}

.empty-state {
  padding: 24px;
  text-align: center;
  color: var(--mu);
  font-size: 13px;
}

.empty-banner {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 16px;
  padding: 14px 18px;
  border-radius: 16px;
  background: var(--well);
  border: 1px solid var(--line);
  color: var(--tx);
}

.empty-banner svg {
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  fill: none;
  stroke: var(--mu);
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.empty-banner b {
  display: block;
  font-size: 14px;
}

.empty-banner p {
  margin: 2px 0 0;
  font-size: 12.5px;
  color: var(--mu);
}

.empty-banner a {
  color: var(--iris);
  font-weight: 700;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.truncation-notice {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--raised);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: var(--fs-xs);
  color: var(--mu);
}

.segment-filters {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.date-field {
  display: grid;
  gap: 4px;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--mu);
}

.date-input {
  min-height: 44px;
  border-radius: 12px;
  padding: 0 10px;
  font-size: var(--fs-xs);
}

.pagination-bar {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.page-indicator {
  font-size: var(--fs-xs);
  color: var(--mu);
}

.pagination-btn {
  min-height: 44px;
  min-width: 44px;
}
</style>
