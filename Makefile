.PHONY: all verify verify-gpu test lint typecheck dev down

all: verify

verify:
	pnpm verify

verify-gpu:
	nvidia-smi
	ffmpeg -hide_banner -encoders | grep nvenc
	pnpm verify-gpu

test:
	pnpm test

lint:
	pnpm lint

typecheck:
	pnpm typecheck

dev:
	docker compose up -d

down:
	docker compose down

