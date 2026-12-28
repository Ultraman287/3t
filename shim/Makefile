# On the headset:  make            both libraries, built from whichever sources exist
#                  make demo       build/demo (demo.c on the real headset backend)
#                  make run        10 s of the demo, holding the XR lock
#                  make validate   the same under Vulkan validation; fails on any message that the runtime
#                                  does not also cause on its own (a run with no panels is the baseline)
#                  make STUB=dir   use dir/raster.c and dir/mic.c in place of ours
# O=dir puts the output elsewhere. Link the app with build/libtx_xr.a or build/libtx_sim.a plus $(LIBS).
O ?= build
STUB ?= .
CC = gcc
PKGS = pangocairo cairo libpipewire-0.3
CFLAGS ?= -O2 -g
override CFLAGS += -std=gnu11 -D_GNU_SOURCE= -fPIC -Wall -Wextra -Wno-missing-field-initializers -Iinclude -I. $(shell pkg-config --cflags $(PKGS))
LIBS = $(shell pkg-config --libs $(PKGS)) -lvulkan -ldl -lpthread -lm
SHARED = $(wildcard $(STUB)/raster.c $(STUB)/mic.c $(STUB)/web.c $(STUB)/image.c)
HDRS = tx.h raster.h Makefile
LOCK = flock -w 60 $(HOME)/3t/xr.lock timeout -k 3 20 env DISPLAY=:0 XDG_RUNTIME_DIR=/run/user/1000
SECS ?= 10
CHURN ?= 72
VLAYER = $(HOME)/.local/share/Steam/steamrtarm64/libVkLayer_khronos_validation.so

all: $(O)/libtx_xr.a $(if $(wildcard sim.c),$(O)/libtx_sim.a)
demo: $(O)/demo

$(O)/%.o: %.c $(HDRS) | $(O)
	@echo CC $<; $(CC) $(CFLAGS) -c $< -o $@
$(O)/shared/%.o: $(STUB)/%.c $(HDRS) | $(O)
	@echo CC $<; $(CC) $(CFLAGS) -c $< -o $@
$(O)/shared/web.o: ../tools/web.sh   # built in
# Two builds of qr.c: the simulator's has no way to a camera.
$(O)/qr_sim.o: qr.c $(HDRS) | $(O)
	@echo CC $<; $(CC) $(CFLAGS) -DTX_SIM -c $< -o $@
$(O)/libtx_xr.a: $(O)/xr.o $(O)/qr.o $(patsubst $(STUB)/%.c,$(O)/shared/%.o,$(SHARED))
	ar rcs $@ $^
$(O)/libtx_sim.a: $(O)/sim.o $(O)/qr_sim.o $(patsubst $(STUB)/%.c,$(O)/shared/%.o,$(SHARED))
	ar rcs $@ $^
$(O)/demo: $(O)/demo.o $(O)/libtx_xr.a
	$(CC) $^ -o $@ $(LIBS)
$(O):
	mkdir -p $(O)/shared

run: $(O)/demo
	$(LOCK) $< $(SECS) $(CHURN)

# The layer ships with Steam but without a manifest, so write one.
VENV = VK_ADD_LAYER_PATH=$(abspath $(O)) VK_INSTANCE_LAYERS=VK_LAYER_KHRONOS_validation VK_LOADER_DEBUG=layer
KINDS = grep -E 'VUID|UNASSIGNED' $(1) | sed -E 's/.*Validation (Error|Warning): //; s/0x[0-9a-f]+/H/g' | sort -u
validate: $(O)/demo
	@printf '{"file_format_version":"1.1.0","layer":{"name":"VK_LAYER_KHRONOS_validation","type":"GLOBAL","library_path":"$(VLAYER)","api_version":"1.3.0","implementation_version":"1","description":"validation"}}' > $(O)/VkLayer_validation.json
	$(VENV) $(LOCK) $< 2 -1 > $(O)/validate0.log 2>&1
	$(VENV) $(LOCK) $< $(SECS) $(CHURN) > $(O)/validate1.log 2>&1
	@grep '^frames' $(O)/validate1.log
	@for i in 0 1; do grep -q 'Insert instance layer.*validation' $(O)/validate$$i.log || { echo 'the validation layer did not load'; exit 1; }; done
	@$(call KINDS,$(O)/validate0.log) > $(O)/validate0.txt; $(call KINDS,$(O)/validate1.log) > $(O)/validate1.txt
	@comm -13 $(O)/validate0.txt $(O)/validate1.txt > $(O)/validate.new; cut -c1-500 $(O)/validate.new
	@echo "validation: $$(wc -l < $(O)/validate0.txt) kinds of message from the runtime alone, $$(wc -l < $(O)/validate.new) new with panels"; test ! -s $(O)/validate.new

.PHONY: all demo run validate
