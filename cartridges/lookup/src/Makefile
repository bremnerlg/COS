# Builds lkbuild (index builder), lookupd (daemon) and lkdump (extraction check) into ../bin
CXX      ?= g++
CXXFLAGS ?= -O3 -march=native -std=c++17 -Wall -Wextra
BIN       = ../bin

all: $(BIN)/lkbuild $(BIN)/lkdump $(BIN)/lookupd $(BIN)/lkbooks

$(BIN)/lkbuild: lkbuild.cpp text.h zimraw.h
	@mkdir -p $(BIN)
	$(CXX) $(CXXFLAGS) lkbuild.cpp -o $@ -lzstd -lpthread

$(BIN)/lkdump: lkdump.cpp text.h
	@mkdir -p $(BIN)
	$(CXX) $(CXXFLAGS) lkdump.cpp -o $@ -lzim

$(BIN)/lkbooks: lkbooks.cpp books.h words.h text.h
	@mkdir -p $(BIN)
	$(CXX) $(CXXFLAGS) lkbooks.cpp -o $@ -lxapian

$(BIN)/lookupd: lookupd.cpp books.h words.h text.h pagecache.h zimraw.h
	@mkdir -p $(BIN)
	$(CXX) $(CXXFLAGS) lookupd.cpp -o $@ -lzim -lxapian -lpthread

clean:
	rm -f $(BIN)/lkbuild $(BIN)/lkdump $(BIN)/lookupd $(BIN)/lkbooks

.PHONY: all clean
