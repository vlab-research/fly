package sender_test

import (
	"context"
	"log"
	"time"

	"github.com/vlab-research/exodus/sender"
)

// Example demonstrates basic usage of the Sender package
func Example() {
	// Create a new sender
	s := sender.New("http://gbv-botserver/synthetic", 1*time.Second, false)

	ctx := context.Background()

	// Define users to bail out
	users := []sender.UserTarget{
		{UserID: "user123", PageID: "page456", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user789", PageID: "page101", Platform: "messenger", DestinationForm: "exit-form"},
	}

	// Define metadata for the bailout
	metadata := map[string]interface{}{
		"reason":    "timeout",
		"threshold": 300,
	}

	// Send bailouts with rate limiting, seeing each outcome as it happens
	bailed := 0
	err := s.SendBailouts(ctx, users, metadata, func(a sender.Attempt) error {
		if a.Err == nil {
			bailed++
		}
		return nil
	})
	if err != nil {
		log.Printf("Stopped before every user was attempted: %v", err)
	}

	log.Printf("Successfully bailed %d users", bailed)
}

// Example_dryRun demonstrates using dry run mode for testing
func Example_dryRun() {
	// Create sender in dry run mode
	s := sender.New("http://gbv-botserver/synthetic", 1*time.Second, true)

	ctx := context.Background()

	users := []sender.UserTarget{
		{UserID: "user123", PageID: "page456", Platform: "whatsapp", DestinationForm: "test-form"},
	}

	// This will log what would be sent without actually sending
	attempted := 0
	err := s.SendBailouts(ctx, users, nil, func(sender.Attempt) error {
		attempted++
		return nil
	})
	if err != nil {
		log.Fatalf("Dry run failed: %v", err)
	}

	log.Printf("Dry run: would have bailed %d users", attempted)
}

// Example_singleBailout demonstrates sending a single bailout
func Example_singleBailout() {
	s := sender.New("http://gbv-botserver/synthetic", 0, false)

	ctx := context.Background()

	// Send a single bailout
	target := sender.UserTarget{
		UserID:   "user123",
		PageID:   "page456",
		Platform: "whatsapp",
	}

	err := s.SendBailout(ctx, target, "exit-form", map[string]interface{}{
		"reason": "user_requested",
	})
	if err != nil {
		log.Fatalf("Failed to send bailout: %v", err)
	}

	log.Println("Bailout sent successfully")
}
